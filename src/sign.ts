import { createHmac, timingSafeEqual } from "node:crypto";

export const hmac = (secret: string, text: string) => createHmac("sha256", secret).update(text).digest("hex");

export function sameHex(a: string, b: string): boolean {
  const [x, y] = [Buffer.from(a, "hex"), Buffer.from(b, "hex")];
  // timingSafeEqual throws on length mismatch, so check length first.
  return x.length === y.length && timingSafeEqual(x, y);
}

// Each answer carries a signature over the phone setup, the request, the
// decision, and the expiry. A forged or altered one fails verification, so
// someone who learns a request id still cannot approve it.
//
// The gate once signed a text without a setup, for ntfy, which always ended with
// a digit. This one ends with "]", so an old signature cannot pass (ADR 0017).
export const signDecision = (secret: string, requestId: string, decision: string, expiresAt: number, setup: string) =>
  hmac(secret, JSON.stringify(["phone setup", setup, requestId, decision, expiresAt]));

// Lets the page on the phone fetch the text of one request, and nothing else.
// It covers another kind of list than the one above, so it can never pass for
// an Approve or a Deny, nor they for it (ADR 0012).
export const signView = (secret: string, requestId: string, expiresAt: number, setup: string) =>
  hmac(secret, JSON.stringify(["phone view", setup, requestId, expiresAt]));

export function verifyDecision(
  secret: string,
  requestId: string,
  decision: string,
  expiresAt: number,
  signature: string,
  setup: string,
): boolean {
  return sameHex(signature, signDecision(secret, requestId, decision, expiresAt, setup));
}
