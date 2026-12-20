import { test } from "node:test";
import assert from "node:assert/strict";
import type { Action } from "../approvals.js";
import { handleDecision } from "../webhook.js";
import { signDecision } from "../sign.js";
import { fresh, OWNER } from "./helpers.js";

const secret = "s".repeat(32);
const action: Action = { type: "merge_pr", target: "o/r#1", params: {}, summary: "merge" };

function linkParams(id: string, decision: string, expires: number, key = secret) {
  const sig = signDecision(key, id, decision, expires);
  return new URLSearchParams({ request: id, decision, expires: String(expires), sig });
}

test("a valid button press records the decision and the approver", () => {
  const { store } = fresh();
  const req = store.create(action, 60_000);
  const res = handleDecision(store, secret, linkParams(req.id, "approved", req.expiresAt), OWNER);
  assert.equal(res.status, 200);
  assert.deepEqual(store.check(req.id, req.hash), { result: "approved" });
  assert.equal(store.get(req.id)?.approverId, OWNER);
});

test("a forged signature is rejected, recorded, and changes nothing", () => {
  const { store, db } = fresh();
  const req = store.create(action, 60_000);
  const res = handleDecision(store, secret, linkParams(req.id, "approved", req.expiresAt, "x".repeat(32)), OWNER);
  assert.equal(res.status, 403);
  assert.deepEqual(store.check(req.id, req.hash), { result: "pending" });
  const events = db.prepare("SELECT event FROM events WHERE request_id = ? ORDER BY seq")
    .all(req.id) as { event: string }[];
  assert.ok(events.some((e) => e.event === "rejected"));
});

test("a press after expiry is rejected even with a valid signature", () => {
  const { store, clock } = fresh();
  const req = store.create(action, 60_000);
  clock.advance(60_000);
  const res = handleDecision(store, secret, linkParams(req.id, "approved", req.expiresAt), OWNER);
  assert.equal(res.status, 409);
  assert.deepEqual(store.check(req.id, req.hash), { result: "expired" });
});

test("a second press on a decided request does not change it", () => {
  const { store } = fresh();
  const req = store.create(action, 60_000);
  handleDecision(store, secret, linkParams(req.id, "denied", req.expiresAt), OWNER);
  const res = handleDecision(store, secret, linkParams(req.id, "approved", req.expiresAt), OWNER);
  assert.equal(res.status, 409);
  assert.deepEqual(store.check(req.id, req.hash), { result: "denied" });
});

test("unknown decision values and unknown requests are rejected", () => {
  const { store } = fresh();
  assert.equal(handleDecision(store, secret, linkParams("nope", "maybe", 1), OWNER).status, 400);
  assert.equal(handleDecision(store, secret, linkParams("nope", "approved", 1), OWNER).status, 404);
});
