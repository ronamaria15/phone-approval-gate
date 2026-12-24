import { test } from "node:test";
import assert from "node:assert/strict";
import { hashAction, type Action } from "../approvals.js";
import { fresh, OWNER } from "./helpers.js";

const action: Action = {
  type: "merge_pr",
  target: "ronamaria15/journal#14",
  params: { method: "squash", branch: "deps/upgrade" },
  summary: "Merge PR #14 (dependency upgrade)",
};

test("hash is stable regardless of key order", () => {
  const reordered: Action = {
    summary: action.summary,
    params: { branch: "deps/upgrade", method: "squash" },
    target: action.target,
    type: action.type,
  };
  assert.equal(hashAction(action), hashAction(reordered));
});

test("hash changes when any parameter changes", () => {
  const changed = { ...action, params: { method: "merge", branch: "deps/upgrade" } };
  assert.notEqual(hashAction(action), hashAction(changed));
});

test("pending until decided, then approved with matching hash and approver recorded", () => {
  const { store } = fresh();
  const req = store.create(action, 60_000);
  assert.deepEqual(store.check(req.id, req.hash), { result: "pending" });
  assert.equal(store.decide(req.id, "approved", OWNER), true);
  assert.deepEqual(store.check(req.id, req.hash), { result: "approved" });
  assert.equal(store.get(req.id)?.approverId, OWNER);
});

test("a changed action is rejected even if the original was approved", () => {
  const { store } = fresh();
  const req = store.create(action, 60_000);
  store.decide(req.id, "approved", OWNER);
  const tampered = hashAction({ ...action, params: { method: "merge" } });
  assert.deepEqual(store.check(req.id, tampered), { result: "hash_mismatch" });
});

test("denied requests stay denied", () => {
  const { store } = fresh();
  const req = store.create(action, 60_000);
  store.decide(req.id, "denied", OWNER);
  assert.deepEqual(store.check(req.id, req.hash), { result: "denied" });
  assert.equal(store.decide(req.id, "approved", OWNER), false);
});

test("unanswered requests expire (default deny) and cannot be decided late", () => {
  const { store, clock } = fresh();
  const req = store.create(action, 60_000);
  clock.advance(60_000);
  assert.deepEqual(store.check(req.id, req.hash), { result: "expired" });
  assert.equal(store.decide(req.id, "approved", OWNER), false);
});

test("unknown request id is not found", () => {
  const { store } = fresh();
  assert.deepEqual(store.check("nope", "abc"), { result: "not_found" });
});

test("a decided request is never reused: a new request starts pending", () => {
  const { store } = fresh();
  const first = store.create(action, 60_000);
  store.decide(first.id, "approved", OWNER);
  const second = store.create(action, 60_000);
  assert.notEqual(second.id, first.id);
  assert.deepEqual(store.check(second.id, second.hash), { result: "pending" });
  assert.deepEqual(store.check(first.id, first.hash), { result: "approved" });
});

test("a denial does not block a later request for the same action", () => {
  const { store } = fresh();
  const first = store.create(action, 60_000);
  store.decide(first.id, "denied", OWNER);
  const second = store.create(action, 60_000);
  assert.equal(store.decide(second.id, "approved", OWNER), true);
  assert.deepEqual(store.check(second.id, second.hash), { result: "approved" });
});

test("a malformed command is rejected before anyone is asked", () => {
  const { store } = fresh();
  const bad: Record<string, unknown>[] = [
    { command: "" },
    { command: 5, args: [] },
    { command: "echo" },
    { command: "echo", args: "hi" },
    { command: "echo", args: [1] },
    { args: ["hi"] },
    { command: "echo", args: ["a\0b"] },
  ];
  for (const params of bad) {
    assert.throws(() => store.create({ type: "run", target: "t", params, summary: "s" }, 60_000), /command/, JSON.stringify(params));
  }
});

test("a command too long to show in full on the phone is rejected", () => {
  const { store } = fresh();
  const params = { command: "echo", args: ["x".repeat(2000)] };
  assert.throws(() => store.create({ type: "run", target: "t", params, summary: "s" }, 60_000), /too long/);
});
