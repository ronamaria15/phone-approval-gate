import { z } from "zod";
import type { PhoneSetups, Subscription } from "./phone-setups.js";
import { pushUrl, sendPush } from "./push.js";
import { SETUP_FILES } from "./setup-page.js";

// Setting up the owner's phone (ADR 0009 points 5 to 8, and ADR 0011).

const SETUP_CALLS = ["/setup/list", "/setup/save"];
export const isSetupPath = (pathname: string) => SETUP_CALLS.includes(pathname) || Object.hasOwn(SETUP_FILES, pathname);

// What Chrome gives the page. The keys are checked below.
const Body = z.object({
  endpoint: z.url().max(2048),
  keys: z.object({ p256dh: z.string(), auth: z.string() }),
});

// Exactly this many bytes, written in the one usual way.
function decode(text: string, length: number): Uint8Array<ArrayBuffer> | null {
  const bytes = Buffer.from(text, "base64url");
  return bytes.length === length && bytes.toString("base64url") === text ? new Uint8Array(bytes) : null;
}

async function readSubscription(body: string): Promise<Subscription | null> {
  try {
    const { endpoint, keys: { p256dh, auth } } = Body.parse(JSON.parse(body));
    const point = decode(p256dh, 65);
    if (!point || !decode(auth, 16)) return null;
    // Fails unless it is a real public key. Alerts will be encrypted with it.
    await crypto.subtle.importKey("raw", point, { name: "ECDH", namedCurve: "P-256" }, false, []);
    return { endpoint, p256dh, auth };
  } catch {
    return null;
  }
}

export function pageResponse(body: BodyInit | null, init: ResponseInit): Response {
  const headers = new Headers(init.headers);
  headers.set("Cache-Control", "no-store");
  headers.set("Referrer-Policy", "no-referrer");
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("X-Frame-Options", "DENY");
  headers.set("Cross-Origin-Opener-Policy", "same-origin"); // a site that opens a page of the gate keeps no handle on it
  headers.set("Content-Security-Policy",
    "default-src 'none'; script-src 'self'; worker-src 'self'; connect-src 'self'; manifest-src 'self'; img-src 'self'; style-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'");
  return new Response(body, { status: init.status, headers });
}

// Answers the page's two calls. The caller has shown OWNER_CREDENTIAL.
export async function handleSetup(pathname: string, body: string, { setups, channel, from, limitMs, keepRunning, refuse }: {
  setups: PhoneSetups;
  channel: "chrome" | "ntfy"; // the way that requests reach the owner now
  from: string;    // the gate's own address
  limitMs: number; // for the push service's answer
  keepRunning: (work: Promise<unknown>) => void; // finishes this even if the caller is gone
  refuse: (reason: string) => void;
}): Promise<Response> {
  const key = await setups.pushKey();
  const { publicKey } = key;
  if (pathname === "/setup/list") return Response.json({ publicKey, channel, setups: setups.list() });
  if (pathname !== "/setup/save") return new Response("not found", { status: 404 });

  const phone = await readSubscription(body);
  if (!phone) {
    refuse("bad_request");
    return new Response("bad request", { status: 400 });
  }
  if (!pushUrl(phone.endpoint)) {
    refuse("push_host_not_allowed");
    return new Response("the gate does not send to this push host", { status: 400 });
  }
  const replaced = setups.add(phone);

  // The setup is saved now, whatever happens to these two. An empty push holds
  // no text, so both phones show the same one: a phone was set up.
  // Whoever stole the secret could hang up right after saving. Cloudflare may
  // then stop this request, and the warning to the owner's phone with it.
  const pushes = Promise.all([phone, replaced].map((to) => to && sendPush(to.endpoint, key, from, limitMs)));
  keepRunning(pushes);
  const [test, notice] = await pushes;
  if (notice) console.error(`notice to the replaced phone: ${notice.host} answered ${notice.error ?? `with status ${notice.status}`}`);
  const { host, status, accepted, error } = test!;
  const alert = error ? `No answer from ${host} (${error}). The test alert may still arrive.`
    : accepted ? `${host} accepted the test alert (status ${status}). It should show on this phone within a minute.`
    : `${host} refused the test alert (status ${status}). This phone is set up, but alerts do not reach it.`;
  console.error(`phone set up. ${alert}`);
  return Response.json({
    publicKey, channel, setups: setups.list(), alert,
    replaced: replaced && { id: replaced.id, at: replaced.created_at },
  });
}
