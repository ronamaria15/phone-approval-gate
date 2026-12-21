import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Action } from "../approvals.js";
import { runGated } from "../gate-exec.js";
import { fresh, OWNER } from "./helpers.js";

const action: Action = { type: "merge_pr", target: "o/r#7", params: {}, summary: "merge 7" };

// A real child process that writes a marker file, so we can see whether it ran.
function marker(dir: string) {
  const file = join(dir, "ran.txt");
  return {
    file,
    command: process.execPath,
    args: ["-e", `require("fs").writeFileSync(${JSON.stringify(file)}, "x")`],
  };
}

function withDir(fn: (dir: string) => void) {
  const dir = mkdtempSync(join(tmpdir(), "exec-test-"));
  try { fn(dir); } finally { rmSync(dir, { recursive: true, force: true }); }
}

test("an approved, unused action runs and exits with the command's code", () => {
  withDir((dir) => {
    const { store } = fresh();
    const req = store.create(action, 60_000);
    store.decide(req.id, "approved", OWNER);
    const m = marker(dir);
    const out = runGated(store, { requestId: req.id, hash: req.hash, command: m.command, args: m.args });
    assert.deepEqual(out, { ran: true, exitCode: 0 });
    assert.equal(existsSync(m.file), true);
  });
});

test("a failing command reports its exit code and the approval stays spent", () => {
  const { store } = fresh();
  const req = store.create(action, 60_000);
  store.decide(req.id, "approved", OWNER);
  const out = runGated(store, { requestId: req.id, hash: req.hash, command: process.execPath, args: ["-e", "process.exit(3)"] });
  assert.deepEqual(out, { ran: true, exitCode: 3 });
  // Not refunded: a second attempt is refused.
  assert.deepEqual(store.consume(req.id, req.hash), { result: "refused", reason: "already_consumed" });
});

test("a pending request never runs its command", () => {
  withDir((dir) => {
    const { store } = fresh();
    const req = store.create(action, 60_000);
    const m = marker(dir);
    const out = runGated(store, { requestId: req.id, hash: req.hash, command: m.command, args: m.args });
    assert.deepEqual(out, { ran: false, exitCode: 2, reason: "not_approved" });
    assert.equal(existsSync(m.file), false);
  });
});

test("a denied request never runs its command", () => {
  withDir((dir) => {
    const { store } = fresh();
    const req = store.create(action, 60_000);
    store.decide(req.id, "denied", OWNER);
    const m = marker(dir);
    const out = runGated(store, { requestId: req.id, hash: req.hash, command: m.command, args: m.args });
    assert.equal(out.ran, false);
    assert.equal(existsSync(m.file), false);
  });
});

test("an expired approval is refused even if it was approved in time", () => {
  withDir((dir) => {
    const { store, clock } = fresh();
    const req = store.create(action, 60_000);
    store.decide(req.id, "approved", OWNER);
    clock.advance(60_000);
    const m = marker(dir);
    const out = runGated(store, { requestId: req.id, hash: req.hash, command: m.command, args: m.args });
    assert.deepEqual(out, { ran: false, exitCode: 2, reason: "expired" });
    assert.equal(existsSync(m.file), false);
  });
});

test("a changed action is refused with hash_mismatch", () => {
  withDir((dir) => {
    const { store } = fresh();
    const req = store.create(action, 60_000);
    store.decide(req.id, "approved", OWNER);
    const m = marker(dir);
    const out = runGated(store, { requestId: req.id, hash: "f".repeat(64), command: m.command, args: m.args });
    assert.deepEqual(out, { ran: false, exitCode: 2, reason: "hash_mismatch" });
    assert.equal(existsSync(m.file), false);
  });
});

test("a second run with the same approval is refused", () => {
  withDir((dir) => {
    const { store } = fresh();
    const req = store.create(action, 60_000);
    store.decide(req.id, "approved", OWNER);
    const m = marker(dir);
    runGated(store, { requestId: req.id, hash: req.hash, command: m.command, args: m.args });
    const again = runGated(store, { requestId: req.id, hash: req.hash, command: process.execPath, args: ["-e", "process.exit(0)"] });
    assert.deepEqual(again, { ran: false, exitCode: 2, reason: "already_consumed" });
  });
});

test("an unknown request is refused", () => {
  withDir((dir) => {
    const { store } = fresh();
    const m = marker(dir);
    const out = runGated(store, { requestId: "nope", hash: "x", command: m.command, args: m.args });
    assert.deepEqual(out, { ran: false, exitCode: 2, reason: "not_found" });
  });
});

test("consumption and refusals are written to the audit log", () => {
  const { store, db } = fresh();
  const req = store.create(action, 60_000);
  store.decide(req.id, "approved", OWNER);
  store.consume(req.id, req.hash);
  store.consume(req.id, req.hash);
  const rows = db.prepare("SELECT event FROM events WHERE request_id = ? ORDER BY seq")
    .all(req.id) as { event: string }[];
  assert.deepEqual(rows.map((r) => r.event), ["requested", "decided", "consumed", "refused"]);
});

test("the database refuses a second use of an approval, even with direct SQL", () => {
  const { store, db } = fresh();
  const req = store.create(action, 60_000);
  store.decide(req.id, "approved", OWNER);
  store.consume(req.id, req.hash);
  assert.throws(
    () => db.exec(`UPDATE requests SET consumed_at = 1 WHERE id = '${req.id}'`),
    /already used/,
  );
});
