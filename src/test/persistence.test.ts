import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { ApprovalStore, hashAction, type Action } from "../approvals.js";
import { openDatabase } from "../db.js";
import { fresh, OWNER } from "./helpers.js";

const action: Action = { type: "merge_pr", target: "o/r#9", params: {}, summary: "merge 9" };

test("requests and decisions survive a restart", () => {
  const dir = mkdtempSync(join(tmpdir(), "gate-test-"));
  const path = join(dir, "approvals.db");
  try {
    const first = openDatabase(path, OWNER, "Owner");
    const store1 = new ApprovalStore(first);
    const req = store1.create(action, 60 * 60_000);
    store1.decide(req.id, "approved", OWNER);
    first.close();

    const second = openDatabase(path, OWNER, "Owner");
    const store2 = new ApprovalStore(second);
    assert.deepEqual(store2.check(req.id, req.hash), { result: "approved" });
    assert.equal(store2.get(req.id)?.approverId, OWNER);
    second.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the owner user is seeded once and reopening does not duplicate it", () => {
  const dir = mkdtempSync(join(tmpdir(), "gate-test-"));
  const path = join(dir, "approvals.db");
  try {
    openDatabase(path, OWNER, "Owner").close();
    const db = openDatabase(path, OWNER, "Owner");
    const count = (db.prepare("SELECT COUNT(*) AS n FROM users").get() as { n: number }).n;
    assert.equal(count, 1);
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("every event for a request is recorded in order", () => {
  const { store, db } = fresh();
  const req = store.create(action, 60_000);
  store.check(req.id, req.hash);
  store.decide(req.id, "approved", OWNER);
  store.check(req.id, req.hash);
  const rows = db.prepare("SELECT event, actor_id FROM events WHERE request_id = ? ORDER BY seq")
    .all(req.id) as { event: string; actor_id: string | null }[];
  assert.deepEqual(rows.map((r) => r.event), ["requested", "checked", "decided", "checked"]);
  assert.equal(rows[2].actor_id, OWNER);
});

test("the audit log cannot be updated or deleted, even with direct SQL", () => {
  const { store, db } = fresh();
  const req = store.create(action, 60_000);
  assert.throws(() => db.exec(`UPDATE events SET event = 'tampered' WHERE request_id = '${req.id}'`), /append-only/);
  assert.throws(() => db.exec(`DELETE FROM events WHERE request_id = '${req.id}'`), /append-only/);
});

test("a decided request cannot change status, even with direct SQL", () => {
  const { store, db } = fresh();
  const req = store.create(action, 60_000);
  store.decide(req.id, "approved", OWNER);
  assert.throws(
    () => db.exec(`UPDATE requests SET status = 'denied' WHERE id = '${req.id}'`),
    /cannot change status/,
  );
});

test("an idempotency key cannot be stored twice, even with direct SQL", () => {
  const { store, db } = fresh();
  store.createWithKey(action, 60_000, "dup-key-0000001");
  assert.throws(
    () => db.exec(`INSERT INTO requests (id, action_type, target, params_json, summary, hash, idempotency_key, status, created_at, expires_at)
      VALUES ('x', 't', 't', '{}', 's', 'h', 'dup-key-0000001', 'pending', 0, 1)`),
    /UNIQUE/,
  );
  void store;
});

// The schema exactly as version 1 shipped it (PR #5). Do not update this copy.
const V1_SCHEMA = `
      CREATE TABLE users (
        id           TEXT PRIMARY KEY,
        display_name TEXT NOT NULL,
        created_at   INTEGER NOT NULL
      );
      CREATE TABLE requests (
        id              TEXT PRIMARY KEY,
        action_type     TEXT NOT NULL,
        target          TEXT NOT NULL,
        params_json     TEXT NOT NULL,
        summary         TEXT NOT NULL,
        hash            TEXT NOT NULL,
        idempotency_key TEXT UNIQUE,
        status          TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'denied')),
        created_at      INTEGER NOT NULL,
        expires_at      INTEGER NOT NULL,
        decided_at      INTEGER,
        decided_via     TEXT,
        approver_id     TEXT REFERENCES users(id)
      );
      -- A decided request keeps its status forever.
      CREATE TRIGGER requests_decided_is_final
      BEFORE UPDATE OF status ON requests
      WHEN OLD.status <> 'pending' AND NEW.status <> OLD.status
      BEGIN
        SELECT RAISE(ABORT, 'decided request cannot change status');
      END;
      CREATE TABLE events (
        seq         INTEGER PRIMARY KEY AUTOINCREMENT,
        request_id  TEXT NOT NULL REFERENCES requests(id),
        actor_id    TEXT REFERENCES users(id),
        event       TEXT NOT NULL,
        detail_json TEXT,
        at          INTEGER NOT NULL
      );
      -- The audit log is append-only.
      CREATE TRIGGER events_no_update BEFORE UPDATE ON events
      BEGIN
        SELECT RAISE(ABORT, 'audit log is append-only');
      END;
      CREATE TRIGGER events_no_delete BEFORE DELETE ON events
      BEGIN
        SELECT RAISE(ABORT, 'audit log is append-only');
      END;
      PRAGMA user_version = 1;
`;

test("a version 1 database upgrades in place and keeps its history", () => {
  const dir = mkdtempSync(join(tmpdir(), "gate-test-"));
  const path = join(dir, "approvals.db");
  try {
    const old = new DatabaseSync(path);
    old.exec(V1_SCHEMA);
    const hash = hashAction(action);
    const expires = Date.now() + 60 * 60_000;
    old.exec(`
      INSERT INTO users VALUES ('${OWNER}', 'Owner', 1);
      INSERT INTO requests VALUES ('old-1', '${action.type}', '${action.target}', '{}', '${action.summary}',
        '${hash}', NULL, 'approved', 1, ${expires}, 2, 'phone', '${OWNER}');
      INSERT INTO events (request_id, actor_id, event, at) VALUES ('old-1', '${OWNER}', 'decided', 2);
    `);
    old.close();

    openDatabase(path, OWNER, "Owner").close();
    const db = openDatabase(path, OWNER, "Owner"); // a second open must not migrate again
    const store = new ApprovalStore(db);
    assert.equal((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, 2);
    assert.equal(store.get("old-1")?.approverId, OWNER);
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM events").get() as { n: number }).n, 1);
    assert.deepEqual(store.consume("old-1", hash), { result: "consumed" });
    assert.deepEqual(store.consume("old-1", hash), { result: "refused", reason: "already_consumed" });
    assert.throws(() => db.exec("UPDATE requests SET consumed_at = 1 WHERE id = 'old-1'"), /already used/);
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
