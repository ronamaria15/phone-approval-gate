import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { ApprovalStore, hashAction, type Action } from "../approvals.js";
import { openDatabase, sqliteFile } from "../db.js";
import { PhoneSetups } from "../phone-setups.js";
import { OWNER } from "./helpers.js";

const action: Action = { type: "merge_pr", target: "o/r#9", params: {}, summary: "merge 9" };

test("requests and decisions survive a restart", () => {
  const dir = mkdtempSync(join(tmpdir(), "gate-test-"));
  const path = join(dir, "approvals.db");
  try {
    const first = openDatabase(path, OWNER, "Owner");
    const store1 = new ApprovalStore(sqliteFile(first));
    const req = store1.create(action, 60 * 60_000);
    store1.decide(req.id, "approved", OWNER);
    first.close();

    const second = openDatabase(path, OWNER, "Owner");
    const store2 = new ApprovalStore(sqliteFile(second));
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

// What version 2 added, exactly as it shipped (PR #6). Do not update this copy.
const V2_CHANGE = `
      ALTER TABLE requests ADD COLUMN consumed_at INTEGER;
      CREATE TRIGGER requests_consumed_once
      BEFORE UPDATE OF consumed_at ON requests
      WHEN OLD.consumed_at IS NOT NULL
      BEGIN
        SELECT RAISE(ABORT, 'approval already used');
      END;
      PRAGMA user_version = 2;
`;

// What version 3 added, exactly as it shipped (PR #14). Do not update this copy.
const V3_CHANGE = `
  CREATE TABLE refusals (
    day      TEXT NOT NULL,
    place    TEXT NOT NULL,
    reason   TEXT NOT NULL,
    count    INTEGER NOT NULL,
    first_at INTEGER NOT NULL,
    last_at  INTEGER NOT NULL,
    PRIMARY KEY (day, place, reason)
  ) WITHOUT ROWID;
  CREATE TRIGGER refusals_only_go_up BEFORE UPDATE ON refusals
  WHEN NEW.count <> OLD.count + 1 OR NEW.last_at < OLD.last_at OR NEW.first_at <> OLD.first_at
    OR NEW.day <> OLD.day OR NEW.place <> OLD.place OR NEW.reason <> OLD.reason
  BEGIN
    SELECT RAISE(ABORT, 'refusal counts only go up');
  END;
  -- INSERT OR REPLACE swaps a row without firing the other two triggers. This
  -- one also runs for the gate's own INSERT ... ON CONFLICT, so it allows only
  -- the next count.
  CREATE TRIGGER refusals_never_replaced BEFORE INSERT ON refusals
  WHEN NEW.count IS NOT 1 + (SELECT COALESCE(MAX(count), 0) FROM refusals
      WHERE day = NEW.day AND place = NEW.place AND reason = NEW.reason)
    OR EXISTS (SELECT 1 FROM refusals WHERE day = NEW.day AND place = NEW.place AND reason = NEW.reason
      AND (first_at IS NOT NEW.first_at OR last_at > NEW.last_at))
  BEGIN
    SELECT RAISE(ABORT, 'refusal counts only go up');
  END;
  CREATE TRIGGER refusals_never_deleted BEFORE DELETE ON refusals
  BEGIN
    SELECT RAISE(ABORT, 'refusal counts cannot be deleted');
  END;
  PRAGMA user_version = 3;
`;

// What version 4 added, exactly as it shipped (PR #15). Do not update this copy.
const V4_CHANGE = `
  CREATE INDEX events_refused ON events (request_id, event, detail_json, at)
  WHERE event IN ('refused', 'rejected');
  PRAGMA user_version = 4;
`;

// What version 5 added, exactly as it shipped (PR #26). Do not update this copy.
const V5_CHANGE = `
  CREATE TABLE phone_setups (
    number     INTEGER PRIMARY KEY,
    id         TEXT NOT NULL UNIQUE,
    endpoint   TEXT NOT NULL,
    p256dh     TEXT NOT NULL,
    auth       TEXT NOT NULL,
    seal       TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  -- INSERT OR REPLACE swaps a row without firing the other two triggers. This
  -- one allows only the next number, with an id that was never used.
  CREATE TRIGGER phone_setups_only_added BEFORE INSERT ON phone_setups
  WHEN NEW.number IS NOT 1 + (SELECT COALESCE(MAX(number), 0) FROM phone_setups)
    OR EXISTS (SELECT 1 FROM phone_setups WHERE id = NEW.id)
  BEGIN
    SELECT RAISE(ABORT, 'phone setups are only added to');
  END;
  CREATE TRIGGER phone_setups_never_changed BEFORE UPDATE ON phone_setups
  BEGIN
    SELECT RAISE(ABORT, 'phone setups are only added to');
  END;
  CREATE TRIGGER phone_setups_never_deleted BEFORE DELETE ON phone_setups
  BEGIN
    SELECT RAISE(ABORT, 'phone setups are only added to');
  END;
  CREATE TABLE push_key (
    public_key  TEXT NOT NULL,
    private_key TEXT NOT NULL,
    created_at  INTEGER NOT NULL
  );
  CREATE TRIGGER push_key_made_once BEFORE INSERT ON push_key
  WHEN EXISTS (SELECT 1 FROM push_key)
  BEGIN
    SELECT RAISE(ABORT, 'the push key is made once');
  END;
  CREATE TRIGGER push_key_never_changed BEFORE UPDATE ON push_key
  BEGIN
    SELECT RAISE(ABORT, 'the push key is made once');
  END;
  CREATE TRIGGER push_key_never_deleted BEFORE DELETE ON push_key
  BEGIN
    SELECT RAISE(ABORT, 'the push key is made once');
  END;
  PRAGMA user_version = 5;
`;

for (const [version, schema] of [[1, V1_SCHEMA], [2, V1_SCHEMA + V2_CHANGE], [3, V1_SCHEMA + V2_CHANGE + V3_CHANGE],
  [4, V1_SCHEMA + V2_CHANGE + V3_CHANGE + V4_CHANGE], [5, V1_SCHEMA + V2_CHANGE + V3_CHANGE + V4_CHANGE + V5_CHANGE]] as const)
test(`a version ${version} database upgrades in place and keeps its history`, () => {
  const dir = mkdtempSync(join(tmpdir(), "gate-test-"));
  const path = join(dir, "approvals.db");
  try {
    const old = new DatabaseSync(path);
    old.exec(schema);
    const hash = hashAction(action);
    const expires = Date.now() + 60 * 60_000;
    old.exec(`
      INSERT INTO users VALUES ('${OWNER}', 'Owner', 1);
      INSERT INTO requests (id, action_type, target, params_json, summary, hash, idempotency_key,
        status, created_at, expires_at, decided_at, decided_via, approver_id) VALUES ('old-1', '${action.type}', '${action.target}', '{}', '${action.summary}',
        '${hash}', NULL, 'approved', 1, ${expires}, 2, 'phone', '${OWNER}');
      INSERT INTO events (request_id, actor_id, event, at) VALUES ('old-1', '${OWNER}', 'decided', 2);
    `);
    old.close();

    openDatabase(path, OWNER, "Owner").close();
    const db = openDatabase(path, OWNER, "Owner"); // a second open must not migrate again
    const store = new ApprovalStore(sqliteFile(db));
    assert.equal((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, 6);
    assert.equal(store.get("old-1")?.approverId, OWNER);
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM events").get() as { n: number }).n, 1);
    assert.deepEqual(store.consume("old-1", hash), { result: "consumed" });
    assert.deepEqual(store.consume("old-1", hash), { result: "refused", reason: "already_consumed" });
    store.countRefusal("spend", "wrong_credential");
    store.noteRefusal("old-1", "refused", "bad_request"); // uses the new index
    const setups = new PhoneSetups(sqliteFile(db), { webhookSecret: "w".repeat(32), ownerCredential: "o".repeat(32) });
    assert.deepEqual(setups.list(), []);
    setups.add({ endpoint: "e", p256dh: "p", auth: "a" });
    assert.equal(setups.active()?.endpoint, "e");
    // An approval from before version 6 is not for the gate to merge.
    assert.equal(store.mergeState(store.get("old-1")!), undefined);
    assert.throws(() => db.exec("UPDATE requests SET consumed_at = 1 WHERE id = 'old-1'"), /already used/);
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
