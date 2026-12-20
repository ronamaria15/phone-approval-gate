import { test } from "node:test";
import assert from "node:assert/strict";
import { ApprovalStore, hashAction, type Action } from "../approvals.js";

const action: Action = {
  type: "merge_pr",
  target: "ronamaria15/journal#14",
  params: { method: "squash", branch: "deps/upgrade" },
  summary: "Merge PR #14 (dependency upgrade)",
};

function clock(start = 1_000_000) {
  let t = start;
  return { now: () => t, advance: (ms: number) => (t += ms) };
}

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

test("pending until decided, then approved with matching hash", () => {
  const c = clock();
  const store = new ApprovalStore(c.now);
  const req = store.create(action, 60_000);
  assert.deepEqual(store.check(req.id, req.hash), { result: "pending" });
  assert.equal(store.decide(req.id, "approved"), true);
  assert.deepEqual(store.check(req.id, req.hash), { result: "approved" });
});

test("a changed action is rejected even if the original was approved", () => {
  const store = new ApprovalStore();
  const req = store.create(action, 60_000);
  store.decide(req.id, "approved");
  const tampered = hashAction({ ...action, params: { method: "merge" } });
  assert.deepEqual(store.check(req.id, tampered), { result: "hash_mismatch" });
});

test("denied requests stay denied", () => {
  const store = new ApprovalStore();
  const req = store.create(action, 60_000);
  store.decide(req.id, "denied");
  assert.deepEqual(store.check(req.id, req.hash), { result: "denied" });
  assert.equal(store.decide(req.id, "approved"), false);
});

test("unanswered requests expire (default deny)", () => {
  const c = clock();
  const store = new ApprovalStore(c.now);
  const req = store.create(action, 60_000);
  c.advance(60_000);
  assert.deepEqual(store.check(req.id, req.hash), { result: "expired" });
  assert.equal(store.decide(req.id, "approved"), false);
});

test("unknown request id is not found", () => {
  const store = new ApprovalStore();
  assert.deepEqual(store.check("nope", "abc"), { result: "not_found" });
});

test("a decided request is never reused: a new request starts pending", () => {
  const store = new ApprovalStore();
  const first = store.create(action, 60_000);
  store.decide(first.id, "approved");

  const second = store.create(action, 60_000);
  assert.notEqual(second.id, first.id);
  assert.equal(second.hash, first.hash);
  assert.deepEqual(store.check(second.id, second.hash), { result: "pending" });
  // The earlier approval does not carry over.
  assert.deepEqual(store.check(first.id, first.hash), { result: "approved" });
});

test("a denial does not block a later request for the same action", () => {
  const store = new ApprovalStore();
  const first = store.create(action, 60_000);
  store.decide(first.id, "denied");

  const second = store.create(action, 60_000);
  assert.deepEqual(store.check(second.id, second.hash), { result: "pending" });
  assert.equal(store.decide(second.id, "approved"), true);
  assert.deepEqual(store.check(second.id, second.hash), { result: "approved" });
});
