import { createHmac, timingSafeEqual } from "node:crypto";

// A short or empty key could be guessed, and whoever has the key can approve.
// Both the local server and the Worker refuse to work without a valid one.
export function isValidSecret(secret: string | undefined): secret is string {
  return secret !== undefined && secret.length >= 32;
}

// Each phone button carries a signature over the request, the decision, and
// the expiry. A forged or altered link fails verification, so someone who
// learns a request id still cannot approve it.
export function signDecision(secret: string, requestId: string, decision: string, expiresAt: number): string {
  return createHmac("sha256", secret).update(`${requestId}|${decision}|${expiresAt}`).digest("hex");
}

export function verifyDecision(
  secret: string,
  requestId: string,
  decision: string,
  expiresAt: number,
  signature: string,
): boolean {
  const expected = Buffer.from(signDecision(secret, requestId, decision, expiresAt), "hex");
  const given = Buffer.from(signature, "hex");
  // timingSafeEqual throws on length mismatch, so check length first.
  return given.length === expected.length && timingSafeEqual(given, expected);
}
