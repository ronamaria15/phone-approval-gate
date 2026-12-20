import { test } from "node:test";
import assert from "node:assert/strict";
import { ApprovalStore, type Action } from "../approvals.js";

const action: Action = { type: "merge_pr", target: "o/r#1", params: { m: "squash" }, summary: "merge" };

test("same key and action returns the existing request without a new one", () => {
  const store = new ApprovalStore();
  const first = store.createWithKey(action, 60_000, "attempt-0001-uuid");
  const retry = store.createWithKey(action, 60_000, "attempt-0001-uuid");
  assert.equal(first.reused, false);
  assert.equal(retry.reused, true);
  assert.equal(retry.request.id, first.request.id);
});

test("a retry returns the current status, including a decision made in between", () => {
  const store = new ApprovalStore();
  const first = store.createWithKey(action, 60_000, "attempt-0002-uuid");
  store.decide(first.request.id, "approved");
  const retry = store.createWithKey(action, 60_000, "attempt-0002-uuid");
  assert.equal(retry.request.status, "approved");
});

test("same key with a different action is rejected", () => {
  const store = new ApprovalStore();
  store.createWithKey(action, 60_000, "attempt-0003-uuid");
  const changed = { ...action, params: { m: "merge" } };
  assert.throws(() => store.createWithKey(changed, 60_000, "attempt-0003-uuid"), /different action/);
});

test("no key creates a new request every time", () => {
  const store = new ApprovalStore();
  const a = store.create(action, 60_000);
  const b = store.create(action, 60_000);
  assert.notEqual(a.id, b.id);
});
