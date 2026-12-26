import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createPublicKey, verify } from "node:crypto";
import { runInNewContext } from "node:vm";
import { CONFIG, REQUEST_CREDENTIAL, SPEND_CREDENTIAL, simulate } from "./simulator.js";

// The trial alert through Chrome (ADR 0010). The test Worker waits 0.3 seconds
// before sending, not 20. trial-deployed.test.ts checks the real times.
const GATE = "https://gate.example";
const OWNER_CREDENTIAL = "o".repeat(32);
const PUSH = "https://fcm.googleapis.com/fcm/send/private-address";
const PAGES = ["/trial", "/trial.js", "/trial-worker.js"];
const CALLS = ["/trial/send", "/trial/result"];
const subscription = { endpoint: PUSH, token: "aaa.bbb.ccc", key: "kkk" };
const bearer = (credential: string) => ({ Authorization: `Bearer ${credential}` });
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

interface Push { url: string; method: string; headers: Headers; text(): Promise<string> }

function start(t: TestContext, { bindings = { ...CONFIG, OWNER_CREDENTIAL }, answer = async () => new Response(null, { status: 201 }) }:
  { bindings?: Record<string, string>; answer?: () => Promise<Response> } = {}) {
  const pushes: { url: string; method: string; headers: Record<string, string>; body: string }[] = [];
  const { mf, callObject, logs } = simulate("test", {
    bindings,
    outbound: async (request) => {
      const { url, method, headers } = request as unknown as Push;
      pushes.push({ url, method, headers: Object.fromEntries(headers), body: await request.text() });
      return answer();
    },
  });
  t.after(() => mf.dispose());
  const call = async (path: string, { method = "POST", headers = bearer(OWNER_CREDENTIAL) as Record<string, string>, body = undefined as unknown, origin = GATE } = {}) => {
    const res = await mf.dispatchFetch(`${origin}${path}`, { method, headers, body: typeof body === "object" ? JSON.stringify(body) : body as string | undefined });
    return { status: res.status, text: await res.text(), headers: res.headers };
  };
  return {
    mf, pushes, logs, call,
    send: (body: unknown = subscription) => call("/trial/send", { body }),
    // Waits for the push service's answer, as the page does.
    result: async () => {
      for (;;) {
        const result = JSON.parse((await call("/trial/result")).text);
        if (!result.waiting) return result as { message: string; at?: number };
        await pause(50);
      }
    },
    sql: async (query: string) => (await callObject("/test/sql", query)).json() as Promise<any[]>,
  };
}

const REFUSALS = "SELECT place, reason, count FROM refusals ORDER BY place, reason";

test("the owner's credential sends one empty alert, after the gate has already answered", async (t) => {
  const { send, call, result, pushes, logs, sql } = start(t);
  const began = Date.now();
  const sent = await send();
  assert.equal(sent.status, 202, sent.text);
  assert.equal(JSON.parse(sent.text).waiting, true);
  // The wait starts when the gate gets the request, which is later than the tap.
  assert.match(JSON.parse(sent.text).message, /seconds after the gate got the request\.$/);
  assert.equal(pushes.length, 0);
  // A second tap does not send a second alert.
  const twice = await send();
  assert.deepEqual([twice.status, twice.text], [409, "an alert is already on its way"]);
  assert.deepEqual(await sql(REFUSALS), [{ place: "trial", reason: "already_waiting", count: 1 }]);

  const { message, at } = await result();
  assert.equal(message, "fcm.googleapis.com accepted the alert (status 201).");
  assert.ok(at! >= began + 300, `${at! - began} ms`);
  assert.equal(pushes.length, 1);
  const [{ url, method, headers, body }] = pushes;
  assert.deepEqual([url, method, body], [PUSH, "POST", ""]); // an empty push needs no encryption, and can hold nothing from a request
  assert.equal(headers.authorization, "vapid t=aaa.bbb.ccc, k=kkk");
  assert.deepEqual([headers.urgency, headers.ttl], ["high", "3600"]);
  assert.ok(!JSON.stringify(pushes).includes(OWNER_CREDENTIAL));

  // The log shows the send, without the push address or the keys.
  assert.match(logs.join("\n"), /trial alert: fcm\.googleapis\.com accepted the alert \(status 201\)/);
  assert.doesNotMatch([...logs, sent.text, message].join("\n"), /private-address|aaa|kkk/);
  assert.deepEqual(await sql("SELECT * FROM events"), []);

  // The result is kept for a while, and then forgotten.
  assert.equal(JSON.parse((await call("/trial/result")).text).message, message);
  await pause(3500);
  assert.match(JSON.parse((await call("/trial/result")).text).message, /no result/);
  assert.equal((await send()).status, 202);
});

test("a wrong secret is refused, logged, and counted, and sends nothing", async (t) => {
  const { call, pushes, sql } = start(t);
  const attempts: Record<string, string>[] = [
    {}, bearer("x".repeat(32)), bearer(OWNER_CREDENTIAL.slice(1)), bearer(`${OWNER_CREDENTIAL}o`), { Authorization: OWNER_CREDENTIAL },
    bearer(REQUEST_CREDENTIAL), bearer(SPEND_CREDENTIAL), // Claude's credential and the executor's
    bearer(CONFIG.WEBHOOK_SECRET), bearer(CONFIG.NTFY_TOPIC),
  ];
  for (const path of CALLS) {
    for (const headers of attempts) {
      const res = await call(path, { headers, body: subscription });
      assert.deepEqual([res.status, res.text], [401, "missing or wrong credential"], `${path} ${JSON.stringify(headers)}`);
    }
    // In the address or the body, it could end up in a log, so it does not count.
    assert.equal((await call(`${path}?access_token=${OWNER_CREDENTIAL}`, { headers: {}, body: { ...subscription, secret: OWNER_CREDENTIAL } })).status, 401);
    assert.equal((await call(path, { method: "GET", headers: {} })).status, 401);
    assert.equal((await call(path, { method: "GET" })).status, 405);
  }
  // The owner's credential opens nothing else.
  for (const path of ["/mcp", "/spend"]) assert.equal((await call(path, { body: {} })).status, 401);
  assert.equal((await call("/decide?request=x&decision=approved&expires=1&sig=00")).status, 403);

  await pause(600);
  assert.equal(pushes.length, 0);
  assert.deepEqual(await sql(REFUSALS), [
    { place: "decide", reason: "invalid_signature", count: 1 },
    { place: "mcp", reason: "other_credential", count: 1 },
    { place: "spend", reason: "other_credential", count: 1 },
    { place: "trial", reason: "missing_credential", count: 6 },
    { place: "trial", reason: "other_credential", count: 4 },
    { place: "trial", reason: "wrong_credential", count: 12 },
    { place: "trial", reason: "wrong_method", count: 2 },
  ]);
});

test("a stranger's flood is limited, its body is never read, and the owner still gets through", { timeout: 60_000 }, async (t) => {
  const { mf, call, send } = start(t);
  let over = false;
  t.after(() => { over = true; });
  const endless = new ReadableStream<Uint8Array>({
    async pull(controller) {
      await pause(1);
      if (over) controller.close();
      else controller.enqueue(new Uint8Array(4096));
    },
  });
  assert.equal((await mf.dispatchFetch(`${GATE}/trial/send`, { method: "POST", body: endless as never, duplex: "half" })).status, 401);
  const statuses = [];
  for (let i = 0; i < 110; i++) statuses.push((await call("/trial/send", { headers: {} })).status);
  assert.deepEqual(statuses, [...Array(99).fill(401), ...Array(11).fill(429)]);
  assert.equal((await send()).status, 202);
});

test("the credential is refused over plain HTTP, and stands out in the log", async (t) => {
  const { call, pushes, sql } = start(t);
  const origin = "http://gate.example";
  for (const path of [...CALLS, ...PAGES]) {
    const method = PAGES.includes(path) ? "GET" : "POST";
    const res = await call(path, { origin, method });
    assert.deepEqual([res.status, res.text], [403, "use HTTPS"], path);
  }
  assert.equal((await call("/trial", { origin, method: "GET", headers: {} })).status, 403);
  // At any other address, it is just as exposed.
  for (const path of ["/mcp", "/spend", "/decide"]) assert.equal((await call(path, { origin })).status, 403);
  await pause(600);
  assert.equal(pushes.length, 0);
  assert.deepEqual(await sql(REFUSALS), [
    { place: "decide", reason: "exposed_credential", count: 1 },
    { place: "mcp", reason: "exposed_credential", count: 1 },
    { place: "spend", reason: "exposed_credential", count: 1 },
    { place: "trial", reason: "exposed_credential", count: 5 },
    { place: "trial", reason: "not_https", count: 1 },
  ]);
});

test("the gate sends only to allowed push hosts, and only a well-formed request", async (t) => {
  const { send, pushes, sql, logs } = start(t);
  const hosts = [
    "https://evil.example/private-address", "http://fcm.googleapis.com/x", "https://fcm.googleapis.com:8443/x",
    "https://fcm.googleapis.com.evil.example/x", "https://evil.example/fcm.googleapis.com", "https://x.fcm.googleapis.com/x",
    "https://fcm.googleapis.com@evil.example/x", "https://user:pass@fcm.googleapis.com/x", "https://fcm.googleapis.com./x",
    "https://127.0.0.1/x", "https://gate.example/decide", "file:///etc/passwd",
  ];
  for (const endpoint of hosts) {
    const res = await send({ ...subscription, endpoint });
    // The answer never repeats the address. The page itself shows the host.
    assert.deepEqual([res.status, res.text], [400, "the gate does not send to this push host"], endpoint);
  }
  const bad = [
    "", "not json", "null", {}, { ...subscription, endpoint: "nonsense" }, { ...subscription, endpoint: 1 },
    { ...subscription, token: "a.b.c\r\nX: y" }, { ...subscription, token: "a.b" }, { ...subscription, key: "k, t=x" }, { ...subscription, key: undefined },
  ];
  for (const body of bad) {
    const res = await send(body);
    assert.deepEqual([res.status, res.text], [400, "bad request"], JSON.stringify(body));
  }
  assert.equal((await send(JSON.stringify(subscription) + " ".repeat(32 * 1024))).status, 413);
  await pause(600);
  assert.equal(pushes.length, 0);
  assert.deepEqual(await sql(REFUSALS), [
    { place: "trial", reason: "bad_request", count: bad.length },
    { place: "trial", reason: "push_host_not_allowed", count: hosts.length },
    { place: "trial", reason: "too_large", count: 1 },
  ]);
  assert.doesNotMatch(logs.join("\n"), /evil|private-address/);
});

test("the push service's refusal is reported by its number, and a redirect is not followed", async (t) => {
  let answer = async () => new Response(`private-address is not known`, { status: 403 });
  const { send, result, pushes, logs } = start(t, { answer: () => answer() });
  await send();
  const refused = await result();
  assert.equal(refused.message, "fcm.googleapis.com refused the alert (status 403).");
  answer = async () => new Response(null, { status: 307, headers: { Location: "https://elsewhere.example/" } });
  await send();
  assert.equal((await result()).message, "fcm.googleapis.com refused the alert (status 307).");
  assert.equal(pushes.length, 2);
  answer = () => new Promise(() => {}); // never answers
  await send();
  assert.match((await result()).message, /^No answer from fcm\.googleapis\.com \(TimeoutError\)/);
  assert.match(logs.join("\n"), /trial alert: .*status 403[^]*status 307[^]*TimeoutError/);
  assert.doesNotMatch(logs.join("\n"), /private-address|elsewhere/);
});

test("without OWNER_CREDENTIAL only the trial is closed", async (t) => {
  const { call, pushes, sql } = start(t, { bindings: CONFIG });
  for (const path of [...PAGES, ...CALLS]) {
    for (const origin of [GATE, "http://gate.example"]) {
      for (const method of ["GET", "POST"]) {
        // Also with no secret at all, which must not count as a match.
        for (const headers of [{}, bearer(""), bearer("undefined"), bearer(OWNER_CREDENTIAL)] as Record<string, string>[]) {
          const res = await call(path, { method, headers, origin });
          assert.deepEqual([res.status, res.text], [404, "not found"], `${method} ${origin}${path}`);
        }
      }
    }
  }
  assert.equal(pushes.length, 0);
  assert.deepEqual(await sql("SELECT * FROM refusals"), []);
  assert.equal((await call("/health", { method: "GET" })).status, 200);
  assert.equal((await call("/spend", { headers: bearer(SPEND_CREDENTIAL), body: { request_id: "nope", hash: "x" } })).status, 409);
});

test("the pages hold no secret, load nothing from outside, and are never stored or framed", async (t) => {
  const { call } = start(t);
  for (const path of PAGES) {
    const { status, text, headers } = await call(path, { method: "GET", headers: {} });
    assert.equal(status, 200, path);
    assert.equal(headers.get("content-type"), path === "/trial" ? "text/html; charset=utf-8" : "text/javascript; charset=utf-8");
    assert.doesNotMatch(text, /https?:|\/\/[a-z]|\/decide|innerHTML|caches|localStorage|indexedDB/i, path);
    assert.ok(!text.includes(OWNER_CREDENTIAL));
    assert.equal((await call(path, { method: "POST" })).status, 404, path);
  }
  for (const [path, method] of [...PAGES.map((p) => [p, "GET"]), ...CALLS.map((p) => [p, "POST"])]) {
    const { headers } = await call(path, { method });
    assert.equal(headers.get("cache-control"), "no-store", path);
    assert.equal(headers.get("referrer-policy"), "no-referrer");
    assert.equal(headers.get("x-content-type-options"), "nosniff");
    assert.equal(headers.get("x-frame-options"), "DENY");
    assert.equal(headers.get("content-security-policy"),
      "default-src 'none'; script-src 'self'; worker-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'");
  }
  for (const path of ["/trial/", "/trial/x", "/trial.js/", "/trial/send/"]) assert.equal((await call(path)).status, 404, path);
});

test("the alert shows a fixed text, whatever the push holds", async (t) => {
  const { call } = start(t);
  const listeners: Record<string, (event: unknown) => void> = {};
  const shown: unknown[] = [];
  runInNewContext((await call("/trial-worker.js", { method: "GET" })).text, { self: {
    addEventListener: (name: string, run: (event: unknown) => void) => { listeners[name] = run; },
    skipWaiting: () => {},
    registration: { showNotification: async (...args: unknown[]) => { shown.push(args); } },
  } });
  const waits: unknown[] = [];
  listeners.push({ data: { text: () => "Approve https://evil.example" }, waitUntil: (work: unknown) => waits.push(work) });
  assert.equal(waits.length, 1);
  assert.equal(JSON.stringify(shown), JSON.stringify([["Test alert", { body: "This is only a test from your gate. There is nothing to approve." }]]));
  assert.deepEqual(Object.keys(listeners).sort(), ["install", "push"]); // nothing happens on a tap
});

// Runs the real page script against the real Worker, with a stand-in for the
// parts that only a phone has.
async function openPage(gate: ReturnType<typeof start>, { endpoint = PUSH, permission = "granted" } = {}) {
  const elements: Record<string, any> = Object.fromEntries(["secret", "send", "last", "host", "status"].map((id) => [id, { value: "", textContent: "" }]));
  const steps: string[] = [];
  const phone = { offline: false, applicationServerKey: new ArrayBuffer(0) };
  const sent: { path: string; init: any }[] = [];
  const registration = { pushManager: {
    getSubscription: async () => ({ unsubscribe: async () => { steps.push("old one removed"); } }),
    subscribe: async (options: { userVisibleOnly: boolean; applicationServerKey: ArrayBuffer }) => {
      steps.push("subscribed");
      assert.equal(options.userVisibleOnly, true);
      phone.applicationServerKey = options.applicationServerKey;
      return { endpoint };
    },
  } };
  runInNewContext((await gate.call("/trial.js", { method: "GET" })).text, {
    document: { getElementById: (id: string) => elements[id] },
    Notification: { requestPermission: async () => permission },
    navigator: { serviceWorker: { register: async () => registration, ready: Promise.resolve(registration) } },
    location: { origin: GATE },
    fetch: async (path: string, init: any) => {
      if (phone.offline) throw new TypeError("Failed to fetch");
      sent.push({ path, init });
      return gate.mf.dispatchFetch(`${GATE}${path}`, { method: init.method, headers: init.headers, body: init.body });
    },
    setTimeout: (run: () => void, ms: number) => setTimeout(run, ms / 30),
    crypto: globalThis.crypto, btoa, TextEncoder, URL, Uint8Array,
  });
  const tap = (id: string, secret = OWNER_CREDENTIAL) => {
    elements.secret.value = secret;
    return elements[id].onclick() as Promise<void>;
  };
  return { elements, steps, sent, phone, tap };
}

test("the page signs with a throwaway key that never leaves it, and shows the host and the result", async (t) => {
  const gate = start(t);
  const { elements, steps, sent, phone, tap } = await openPage(gate);
  const done = tap("send", ` ${OWNER_CREDENTIAL}\n`); // as pasted
  await pause(150);
  phone.offline = true; // the screen is off, and the phone loses its connection
  await pause(800);
  assert.equal(gate.pushes.length, 1); // the alert does not need the page
  phone.offline = false;
  await done;
  assert.deepEqual(steps, ["old one removed", "subscribed"]);
  assert.equal(elements.host.textContent, "Push host: fcm.googleapis.com");
  assert.match(elements.status.textContent, /^fcm\.googleapis\.com accepted the alert \(status 201\)\. .*\d/);
  assert.equal(elements.secret.value, ""); // not left on the screen

  // Only a signed token and the public key were sent, and they match.
  const body = JSON.parse(sent.find(({ path }) => path === "/trial/send")!.init.body);
  assert.deepEqual(Object.keys(body).sort(), ["endpoint", "key", "token"]);
  const raw = Buffer.from(phone.applicationServerKey);
  assert.deepEqual([raw.length, raw.toString("base64url")], [65, body.key]);
  const [header, claims, signature] = body.token.split(".");
  const key = createPublicKey({ format: "jwk", key: { kty: "EC", crv: "P-256", x: raw.subarray(1, 33).toString("base64url"), y: raw.subarray(33).toString("base64url") } });
  assert.ok(verify("sha256", Buffer.from(`${header}.${claims}`), { key, dsaEncoding: "ieee-p1363" }, Buffer.from(signature, "base64url")));
  const read = (part: string) => JSON.parse(Buffer.from(part, "base64url").toString());
  assert.deepEqual(read(header), { typ: "JWT", alg: "ES256" });
  const { aud, sub, exp } = read(claims);
  assert.deepEqual([aud, sub], ["https://fcm.googleapis.com", GATE]);
  assert.ok(exp > Date.now() / 1000 + 600 && exp < Date.now() / 1000 + 24 * 3600);
  // The secret was only ever in the header.
  for (const { path, init } of sent) {
    assert.ok(!(path + (init.body ?? "")).includes(OWNER_CREDENTIAL));
    assert.equal(init.headers.Authorization, `Bearer ${OWNER_CREDENTIAL}`);
  }

  // Chrome dropped the page: a new one can still ask what happened.
  const reopened = await openPage(gate);
  await reopened.tap("last");
  assert.match(reopened.elements.status.textContent, /accepted the alert \(status 201\)/);
  assert.deepEqual(reopened.steps, []);
});

test("the page shows a refusal, whoever refused", async (t) => {
  const gate = start(t, { answer: async () => new Response(null, { status: 403 }) });
  const blocked = await openPage(gate, { endpoint: "https://push.evil.example/private-address" });
  await blocked.tap("send");
  assert.equal(blocked.elements.host.textContent, "Push host: push.evil.example");
  assert.match(blocked.elements.status.textContent, /does not send to this push host.*400/);
  assert.doesNotMatch(JSON.stringify(blocked.elements), /private-address/);

  const { elements, tap, sent } = await openPage(gate);
  await tap("send", "wrong");
  assert.match(elements.status.textContent, /missing or wrong credential.*401/);
  await tap("send");
  assert.match(elements.status.textContent, /refused the alert \(status 403\)/);
  assert.equal(elements.send.disabled, false);

  const denied = await openPage(gate, { permission: "denied" });
  await denied.tap("send");
  assert.match(denied.elements.status.textContent, /not allowed/i);
  assert.equal(denied.sent.length, 0);
  assert.ok(sent.length > 0);
});

test("a second tap during the wait keeps the subscription that the alert goes to", async (t) => {
  const gate = start(t);
  const { tap } = await openPage(gate);
  const first = tap("send");
  while (!gate.pushes.length && JSON.parse((await gate.call("/trial/result")).text).waiting !== true) await pause(10);
  const again = await openPage(gate); // the page was closed and opened again
  await again.tap("send");
  await first;
  assert.deepEqual(again.steps, []); // nothing removed, nothing new
  assert.deepEqual(again.sent.filter(({ path }) => path === "/trial/send"), []);
  assert.match(again.elements.status.textContent, /accepted the alert \(status 201\)/);
  assert.equal(gate.pushes.length, 1);
});

test("the page names a problem with the secret's characters, and sends nothing", { timeout: 20_000 }, async (t) => {
  const gate = start(t);
  for (const secret of ["", "two words", "caf\u00e9", "\u201cquoted\u201d", "a\u200bb"]) {
    for (const button of ["send", "last"]) {
      const { elements, steps, sent, tap } = await openPage(gate);
      await Promise.race([tap(button, secret), pause(500)]); // it must not try again forever
      assert.match(elements.status.textContent, /^The secret is empty, or has a character/, JSON.stringify([button, secret]));
      assert.deepEqual([steps, sent], [[], []]);
      assert.equal(elements[button].disabled, false);
    }
  }
});
