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

test("a signature for a phone setup and one for ntfy can never pass for each other", () => {
  const forSetup = signDecision(secret, "req1", "approved", 123, "phone1");
  assert.equal(verifyDecision(secret, "req1", "approved", 123, forSetup, "phone1"), true);
  for (const other of [undefined, "", "phone2"]) {
    assert.equal(verifyDecision(secret, "req1", "approved", 123, forSetup, other), false, `setup ${other}`);
    assert.equal(verifyDecision(secret, "req1", "approved", 123, signDecision(secret, "req1", "approved", 123, other), "phone1"), false, `setup ${other}`);
  }
  // Nor by moving the setup into another field, however it is written there.
  for (const id of ["phone1|req1", "req1|phone1", "phone setup|phone1|req1", '["phone setup","phone1","req1","approved",123]']) {
    assert.equal(verifyDecision(secret, id, "approved", 123, forSetup), false, id);
    assert.equal(verifyDecision(secret, "req1", "approved", 123, signDecision(secret, id, "approved", 123), "phone1"), false, id);
  }
  // Or by moving the border between two fields.
  assert.equal(verifyDecision(secret, "1req1", "approved", 123, forSetup, "phone"), false);
  assert.equal(verifyDecision(secret, "req1", "approved", 123, signDecision(secret, 'b","req1', "approved", 123, "a"), 'a","b'), false);
});

test("wrong secret and malformed signatures are rejected", () => {
  const sig = signDecision(secret, "req1", "approved", 123);
  assert.equal(verifyDecision("b".repeat(32), "req1", "approved", 123, sig), false);
  assert.equal(verifyDecision(secret, "req1", "approved", 123, "zz"), false);
  assert.equal(verifyDecision(secret, "req1", "approved", 123, ""), false);
});
