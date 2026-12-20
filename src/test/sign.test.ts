import { test } from "node:test";
import assert from "node:assert/strict";
import { signDecision, verifyDecision } from "../sign.js";

const secret = "a".repeat(32);

test("valid signature verifies", () => {
  const sig = signDecision(secret, "req1", "approved", 123);
  assert.equal(verifyDecision(secret, "req1", "approved", 123, sig), true);
});

test("changing the decision invalidates the signature", () => {
  const sig = signDecision(secret, "req1", "denied", 123);
  assert.equal(verifyDecision(secret, "req1", "approved", 123, sig), false);
});

test("changing the expiry or request id invalidates the signature", () => {
  const sig = signDecision(secret, "req1", "approved", 123);
  assert.equal(verifyDecision(secret, "req1", "approved", 124, sig), false);
  assert.equal(verifyDecision(secret, "req2", "approved", 123, sig), false);
});

test("wrong secret and malformed signatures are rejected", () => {
  const sig = signDecision(secret, "req1", "approved", 123);
  assert.equal(verifyDecision("b".repeat(32), "req1", "approved", 123, sig), false);
  assert.equal(verifyDecision(secret, "req1", "approved", 123, "zz"), false);
  assert.equal(verifyDecision(secret, "req1", "approved", 123, ""), false);
});
