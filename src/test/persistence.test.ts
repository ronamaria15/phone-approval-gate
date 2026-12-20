import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ApprovalStore, type Action } from "../approvals.js";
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
