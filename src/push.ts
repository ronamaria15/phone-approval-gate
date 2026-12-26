import { createCipheriv, createECDH, hkdfSync, randomBytes, type ECDH } from "node:crypto";
import { withTimeLimit } from "./time-limit.js";

// Sends to Chrome's push service, signed with the gate's own key (RFC 8292).

// The phone supplies the address, so the gate sends only to hosts it knows.
// Google documents this one (ADR 0009). Add another only with a source.
const PUSH_HOSTS = ["fcm.googleapis.com"];

// Both parts as base64url: the public one is the 65-byte point that Chrome
// wants, and the private one is the number "d".
export interface PushKey {
  publicKey: string;
  privateKey: string;
}

const base64url = (bytes: ArrayBuffer | string) => Buffer.from(bytes as string).toString("base64url");
const ECDSA = { name: "ECDSA", namedCurve: "P-256" };

export async function makePushKey(): Promise<PushKey> {
  const pair = await crypto.subtle.generateKey(ECDSA, true, ["sign", "verify"]) as { publicKey: CryptoKey; privateKey: CryptoKey };
  const { d } = await crypto.subtle.exportKey("jwk", pair.privateKey) as { d: string };
  return { publicKey: base64url(await crypto.subtle.exportKey("raw", pair.publicKey) as ArrayBuffer), privateKey: d };
}

// The address to send to, or null if the gate does not send there.
export function pushUrl(endpoint: string): URL | null {
  const url = new URL(endpoint);
  return url.protocol === "https:" && PUSH_HOSTS.includes(url.host) && !url.username && !url.password ? url : null;
}

// Shows the push service that the gate sent this. Good for one service, and
// for an hour. `from` is the gate's address, in case the service has questions.
async function token({ publicKey, privateKey }: PushKey, to: string, from: string): Promise<string> {
  const point = Buffer.from(publicKey, "base64url");
  const key = await crypto.subtle.importKey("jwk", {
    kty: "EC", crv: "P-256", d: privateKey, x: point.subarray(1, 33).toString("base64url"), y: point.subarray(33).toString("base64url"),
  }, ECDSA, false, ["sign"]);
  const unsigned = `${base64url(JSON.stringify({ typ: "JWT", alg: "ES256" }))}.${
    base64url(JSON.stringify({ aud: to, exp: Math.floor(Date.now() / 1000) + 3600, sub: from }))}`;
  return `${unsigned}.${base64url(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, Buffer.from(unsigned)))}`;
}

const newKeyPair = () => {
  const pair = createECDH("prime256v1");
  pair.generateKeys();
  return pair;
};

// Encrypts a push so that only this phone's Chrome can read it (RFC 8291, with
// the format of RFC 8188). A push service takes at most 4096 bytes, and this
// adds 103. Only the test with the RFC's example chooses the last two.
export function encryptPush(phone: { p256dh: string; auth: string }, text: string, pair: ECDH = newKeyPair(), salt: Uint8Array = randomBytes(16)): Uint8Array<ArrayBuffer> {
  const theirs = Buffer.from(phone.p256dh, "base64url");
  const ours = pair.getPublicKey();
  const derive = (secret: Uint8Array, salt: Uint8Array, info: string | Uint8Array, length: number) =>
    new Uint8Array(hkdfSync("sha256", secret, salt, info, length));
  const secret = derive(pair.computeSecret(theirs), Buffer.from(phone.auth, "base64url"),
    Buffer.concat([Buffer.from("WebPush: info\0"), theirs, ours]), 32);
  const cipher = createCipheriv("aes-128-gcm",
    derive(secret, salt, "Content-Encoding: aes128gcm\0", 16), derive(secret, salt, "Content-Encoding: nonce\0", 12));
  const recordSize = Buffer.alloc(4);
  recordSize.writeUInt32BE(4096);
  return new Uint8Array(Buffer.concat([
    salt, recordSize, Buffer.from([ours.length]), ours,
    cipher.update(text, "utf8"), cipher.update(Buffer.from([2])), cipher.final(), cipher.getAuthTag(), // 2 marks the end
  ]));
}

// Sends an encrypted push, or an empty one, which has nothing to encrypt. Never
// throws, and says what happened without the address or anything the push
// service wrote.
export async function sendPush(endpoint: string, key: PushKey, from: string, limitMs: number,
  // An hour for the empty one, so that a late alert is seen as late and not as lost.
  { body, ttlSeconds = 3600 }: { body?: Uint8Array<ArrayBuffer>; ttlSeconds?: number } = {}):
  Promise<{ host: string; status?: number; accepted: boolean; error?: string }> {
  const url = pushUrl(endpoint);
  if (!url) return { host: "a host that is not allowed", accepted: false, error: "not sent" };
  try {
    const { ok, status } = await withTimeLimit(limitMs, async (signal) => fetch(url, {
      method: "POST",
      headers: {
        Authorization: `vapid t=${await token(key, url.origin, from)}, k=${key.publicKey}`,
        Urgency: "high",
        TTL: String(ttlSeconds),
        ...(body && { "Content-Encoding": "aes128gcm", "Content-Type": "application/octet-stream" }),
      },
      body,
      redirect: "manual",
      signal,
    }));
    return { host: url.host, status, accepted: ok };
  } catch (err) {
    return { host: url.host, accepted: false, error: (err as Error).name };
  }
}
