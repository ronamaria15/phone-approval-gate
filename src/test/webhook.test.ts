import { test } from "node:test";
import assert from "node:assert/strict";
import { ApprovalStore, type Action } from "../approvals.js";
import { handleDecision } from "../webhook.js";
import { signDecision } from "../sign.js";

const secret = "s".repeat(32);
const action: Action = { type: "merge_pr", target: "o/r#1", params: {}, summary: "merge" };

function clock(start = 1_000_000) {
  let t = start;
  return { now: () => t, advance: (ms: number) => (t += ms) };
}

function linkParams(id: string, decision: string, expires: number, key = secret) {
  const sig = signDecision(key, id, decision, expires);
  return new URLSearchParams({ request: id, decision, expires: String(expires), sig });
}

test("a valid button press records the decision", () => {
  const store = new ApprovalStore();
  const req = store.create(action, 60_000);
  const res = handleDecision(store, secret, linkParams(req.id, "approved", req.expiresAt));
  assert.equal(res.status, 200);
  assert.deepEqual(store.check(req.id, req.hash), { result: "approved" });
});

test("a forged signature is rejected and records nothing", () => {
  const store = new ApprovalStore();
  const req = store.create(action, 60_000);
  const res = handleDecision(store, secret, linkParams(req.id, "approved", req.expiresAt, "x".repeat(32)));
  assert.equal(res.status, 403);
  assert.deepEqual(store.check(req.id, req.hash), { result: "pending" });
});

test("a press after expiry is rejected even with a valid signature", () => {
  const c = clock();
  const store = new ApprovalStore(c.now);
  const req = store.create(action, 60_000);
  c.advance(60_000);
  const res = handleDecision(store, secret, linkParams(req.id, "approved", req.expiresAt));
  assert.equal(res.status, 409);
  assert.deepEqual(store.check(req.id, req.hash), { result: "expired" });
});

test("a second press on a decided request does not change it", () => {
  const store = new ApprovalStore();
  const req = store.create(action, 60_000);
  handleDecision(store, secret, linkParams(req.id, "denied", req.expiresAt));
  const res = handleDecision(store, secret, linkParams(req.id, "approved", req.expiresAt));
  assert.equal(res.status, 409);
  assert.deepEqual(store.check(req.id, req.hash), { result: "denied" });
});

test("unknown decision values and unknown requests are rejected", () => {
  const store = new ApprovalStore();
  assert.equal(handleDecision(store, secret, linkParams("nope", "maybe", 1)).status, 400);
  assert.equal(handleDecision(store, secret, linkParams("nope", "approved", 1)).status, 404);
});
