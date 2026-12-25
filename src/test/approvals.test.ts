import { test } from "node:test";
import assert from "node:assert/strict";
import { hashAction, type Action } from "../approvals.js";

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
