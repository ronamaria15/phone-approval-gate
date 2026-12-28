import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { signDecision, verifyDecision } from "../sign.js";

const secret = "a".repeat(32);
const phone = "phone1";

test("valid signature verifies", () => {
  const sig = signDecision(secret, "req1", "approved", 123, phone);
  assert.equal(verifyDecision(secret, "req1", "approved", 123, sig, phone), true);
});

test("changing the decision invalidates the signature", () => {
  const sig = signDecision(secret, "req1", "denied", 123, phone);
  assert.equal(verifyDecision(secret, "req1", "approved", 123, sig, phone), false);
});

test("changing the expiry or request id invalidates the signature", () => {
  const sig = signDecision(secret, "req1", "approved", 123, phone);
  assert.equal(verifyDecision(secret, "req1", "approved", 124, sig, phone), false);
  assert.equal(verifyDecision(secret, "req2", "approved", 123, sig, phone), false);
});

test("a signature for one phone setup can never pass for another", () => {
  const sig = signDecision(secret, "req1", "approved", 123, "phone1");
  for (const other of ["", "phone2"]) {
    assert.equal(verifyDecision(secret, "req1", "approved", 123, sig, other), false, `setup ${other}`);
    assert.equal(verifyDecision(secret, "req1", "approved", 123, signDecision(secret, "req1", "approved", 123, other), "phone1"), false, `setup ${other}`);
  }
  // Nor by moving the border between two fields.
  assert.equal(verifyDecision(secret, "1req1", "approved", 123, sig, "phone"), false);
  assert.equal(verifyDecision(secret, "req1", "approved", 123, signDecision(secret, 'b","req1', "approved", 123, "a"), 'a","b'), false);
});

// Until ADR 0017 the gate signed this text for ntfy's buttons. Those signatures
// were made with the real key, so no field may make one count.
test("a signature for ntfy, which names no phone setup, never verifies", () => {
  const old = (id: string) => createHmac("sha256", secret).update(`${id}|approved|123`).digest("hex");
  for (const id of ["req1", "phone1|req1", "req1|phone1", "phone setup|phone1|req1", '["phone setup","phone1","req1","approved",123]']) {
    for (const setup of ["", "undefined", "phone1"]) assert.equal(verifyDecision(secret, id, "approved", 123, old(id), setup), false, id);
    assert.equal(verifyDecision(secret, "req1", "approved", 123, old(id), "phone1"), false, id);
  }
});

test("wrong secret and malformed signatures are rejected", () => {
  const sig = signDecision(secret, "req1", "approved", 123, phone);
  assert.equal(verifyDecision("b".repeat(32), "req1", "approved", 123, sig, phone), false);
  assert.equal(verifyDecision(secret, "req1", "approved", 123, "zz", phone), false);
  assert.equal(verifyDecision(secret, "req1", "approved", 123, "", phone), false);
});
