import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { ApprovalStore, type Action } from "../approvals.js";
import { openDatabase } from "../db.js";
import { runGated } from "../gate-exec.js";
import { fresh, OWNER } from "./helpers.js";

const action: Action = { type: "merge_pr", target: "o/r#7", params: {}, summary: "merge 7" };

// An action whose approved params are the exact command to run.
function run(command: string, args: string[]): Action {
  return { type: "run_command", target: "local", params: { command, args }, summary: "run it" };
}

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
    const m = marker(dir);
    const req = store.create(run(m.command, m.args), 60_000);
    store.decide(req.id, "approved", OWNER);
    const out = runGated(store, { requestId: req.id, hash: req.hash });
    assert.deepEqual(out, { ran: true, exitCode: 0 });
    assert.equal(existsSync(m.file), true);
  });
});

test("a failing command reports its exit code and the approval stays spent", () => {
  const { store } = fresh();
  const req = store.create(run(process.execPath, ["-e", "process.exit(3)"]), 60_000);
  store.decide(req.id, "approved", OWNER);
  const out = runGated(store, { requestId: req.id, hash: req.hash });
  assert.deepEqual(out, { ran: true, exitCode: 3 });
  // Not refunded: a second attempt is refused.
  assert.deepEqual(store.consume(req.id, req.hash), { result: "refused", reason: "already_consumed" });
});

test("a pending request never runs its command", () => {
  withDir((dir) => {
    const { store } = fresh();
    const m = marker(dir);
    const req = store.create(run(m.command, m.args), 60_000);
    const out = runGated(store, { requestId: req.id, hash: req.hash });
    assert.deepEqual(out, { ran: false, exitCode: 2, reason: "not_approved" });
    assert.equal(existsSync(m.file), false);
  });
});

test("a denied request never runs its command", () => {
  withDir((dir) => {
    const { store } = fresh();
    const m = marker(dir);
    const req = store.create(run(m.command, m.args), 60_000);
    store.decide(req.id, "denied", OWNER);
    const out = runGated(store, { requestId: req.id, hash: req.hash });
    assert.equal(out.ran, false);
    assert.equal(existsSync(m.file), false);
  });
});

test("an expired approval is refused even if it was approved in time", () => {
  withDir((dir) => {
    const { store, clock } = fresh();
    const m = marker(dir);
    const req = store.create(run(m.command, m.args), 60_000);
    store.decide(req.id, "approved", OWNER);
    clock.advance(60_000);
    const out = runGated(store, { requestId: req.id, hash: req.hash });
    assert.deepEqual(out, { ran: false, exitCode: 2, reason: "expired" });
    assert.equal(existsSync(m.file), false);
  });
});

test("a changed action is refused with hash_mismatch", () => {
  withDir((dir) => {
    const { store } = fresh();
    const m = marker(dir);
    const req = store.create(run(m.command, m.args), 60_000);
    store.decide(req.id, "approved", OWNER);
    const out = runGated(store, { requestId: req.id, hash: "f".repeat(64) });
    assert.deepEqual(out, { ran: false, exitCode: 2, reason: "hash_mismatch" });
    assert.equal(existsSync(m.file), false);
  });
});

test("a second run with the same approval is refused", () => {
  withDir((dir) => {
    const { store } = fresh();
    const m = marker(dir);
    const req = store.create(run(m.command, m.args), 60_000);
    store.decide(req.id, "approved", OWNER);
    runGated(store, { requestId: req.id, hash: req.hash });
    const again = runGated(store, { requestId: req.id, hash: req.hash });
    assert.deepEqual(again, { ran: false, exitCode: 2, reason: "already_consumed" });
  });
});

test("an unknown request is refused", () => {
  const { store } = fresh();
  const out = runGated(store, { requestId: "nope", hash: "x" });
  assert.deepEqual(out, { ran: false, exitCode: 2, reason: "not_found" });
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

test("an approval with no command is refused, logged, and not spent", () => {
  const { store, db } = fresh();
  const req = store.create(action, 60_000);
  store.decide(req.id, "approved", OWNER);
  const out = runGated(store, { requestId: req.id, hash: req.hash });
  assert.deepEqual(out, { ran: false, exitCode: 2, reason: "no_command" });
  assert.equal(store.get(req.id)?.consumedAt, undefined);
  const last = db.prepare("SELECT event, detail_json FROM events ORDER BY seq DESC LIMIT 1").get() as { event: string; detail_json: string };
  assert.equal(last.event, "refused");
  assert.deepEqual(JSON.parse(last.detail_json), { reason: "no_command" });
});

// Drives the real CLI against a real database file.
function cli(dir: string, approved: Action, extra: string[]) {
  const path = join(dir, "approvals.db");
  const db = openDatabase(path, OWNER, "Owner");
  const store = new ApprovalStore(db);
  const req = store.create(approved, 60_000);
  store.decide(req.id, "approved", OWNER);
  db.close();
  const script = fileURLToPath(new URL("../execute.js", import.meta.url));
  return spawnSync(process.execPath, [script, "--request", req.id, "--hash", req.hash, ...extra], {
    env: { ...process.env, DB_PATH: path, OWNER_ID: OWNER },
    encoding: "utf8",
  });
}

test("the CLI runs the approved command", () => {
  withDir((dir) => {
    const m = marker(dir);
    const out = cli(dir, run(m.command, m.args), []);
    assert.equal(out.status, 0);
    assert.equal(existsSync(m.file), true);
  });
});

test("the CLI refuses a command that was swapped in after approval", () => {
  withDir((dir) => {
    const swapped = marker(dir);
    const out = cli(dir, run("echo", ["harmless"]), ["--", swapped.command, ...swapped.args]);
    assert.equal(out.status, 2);
    assert.equal(existsSync(swapped.file), false);
    assert.doesNotMatch(out.stdout, /harmless/);
  });
});
