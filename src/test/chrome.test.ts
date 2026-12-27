import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createDecipheriv, createECDH, hkdfSync, randomBytes } from "node:crypto";
import { runInNewContext } from "node:vm";
import type { Action } from "../approvals.js";
import type { AlertData } from "../chrome-notify.js";
import { describeAction, describeSummary } from "../command.js";
import { encryptPush } from "../push.js";
import { signDecision, signView, verifyDecision } from "../sign.js";
import { CONFIG, REQUEST_CREDENTIAL, SECRET, simulate } from "./simulator.js";

// Real alerts through Chrome, and the page that answers them (ADR 0009, points
// 1 to 4 and 9 to 13, and ADR 0012).
const GATE = "https://gate.example";
const OWNER_CREDENTIAL = "o".repeat(32);
const { NTFY_TOPIC: _topic, NTFY_TOKEN: _token, NTFY_SERVER: _server, ...rest } = CONFIG;
// Nothing of ntfy is needed. The value is as a phone's keyboard may write it.
const CHROME = { ...rest, OWNER_CREDENTIAL, ALERTS: " Chrome " };
const REJECTED = "SELECT detail_json FROM events WHERE event = 'rejected' ORDER BY seq";
const NOTIFIED = "SELECT detail_json FROM events WHERE event = 'notified' ORDER BY seq";
const action: Action = { type: "run_command", target: "server", params: { command: "rm", args: ["-rf", "my files"] }, summary: "Just listing" };

interface Push { url: string; headers: Record<string, string>; body: Buffer }
interface Reply { request_id: string; hash: string; notification_sent: boolean; notification_error?: string }

// What a phone's Chrome does with a push, as RFC 8291 and RFC 8188 say.
function decrypt(body: Buffer, privateKey: Buffer, auth: Buffer): string {
  const [salt, idLength] = [body.subarray(0, 16), body[20]];
  assert.ok(body.readUInt32BE(16) >= body.length - 21 - idLength, "more than one record");
  const theirs = body.subarray(21, 21 + idLength);
  const pair = createECDH("prime256v1");
  pair.setPrivateKey(privateKey);
  const secret = hkdfSync("sha256", pair.computeSecret(theirs), auth, Buffer.concat([Buffer.from("WebPush: info\0"), pair.getPublicKey(), theirs]), 32);
  const derive = (info: string, length: number) => Buffer.from(hkdfSync("sha256", Buffer.from(secret), salt, `Content-Encoding: ${info}\0`, length));
  const decipher = createDecipheriv("aes-128-gcm", derive("aes128gcm", 16), derive("nonce", 12));
  decipher.setAuthTag(body.subarray(-16));
  const text = Buffer.concat([decipher.update(body.subarray(21 + idLength, -16)), decipher.final()]);
  assert.equal(text.at(-1), 2);
  return text.subarray(0, -1).toString();
}

function start(t: TestContext, { bindings = CHROME as Record<string, string>, answer = async () => new Response(null, { status: 201 }) }:
  { bindings?: Record<string, string>; answer?: () => Promise<Response> } = {}) {
  const pushes: Push[] = [];
  const keys = createECDH("prime256v1");
  keys.generateKeys();
  const auth = randomBytes(16);
  const { mf, callObject, logs } = simulate("test", {
    bindings,
    outbound: async (request) => {
      const { url, headers } = request as unknown as { url: string; headers: Headers };
      pushes.push({ url, headers: Object.fromEntries(headers), body: Buffer.from(await (request as unknown as Request).arrayBuffer()) });
      return answer();
    },
  });
  t.after(() => mf.dispose());
  const send = async (path: string, headers: Record<string, string> = {}, body?: unknown, method = "POST", origin = GATE) => {
    const res = await mf.dispatchFetch(`${origin}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, text: await res.text(), headers: res.headers };
  };
  const signed = (path: string, fields: Record<string, string | number>, origin = GATE) =>
    send(path, { Authorization: `Signed ${new URLSearchParams(Object.entries(fields).map(([k, v]) => [k, String(v)]))}` }, undefined, "POST", origin);
  return {
    pushes, logs, send, signed, mf,
    setUp: async () => {
      const { status, text } = await send("/setup/save", { Authorization: `Bearer ${OWNER_CREDENTIAL}` },
        { endpoint: "https://fcm.googleapis.com/fcm/send/private-address", keys: { p256dh: keys.getPublicKey("base64url"), auth: auth.toString("base64url") } });
      assert.equal(status, 200, text);
      pushes.length = 0; // the test alert
      return JSON.parse(text).setups[0].id as string;
    },
    // What the agent is told.
    ask: async (what: Partial<Action> = {}, ttl_minutes = 30): Promise<Reply> => {
      const { text } = await send("/mcp", { Authorization: `Bearer ${REQUEST_CREDENTIAL}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
        { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "request_approval", arguments: { ...action, ...what, ttl_minutes } } });
      return JSON.parse(JSON.parse(text).result.content[0].text);
    },
    read: (push = pushes.at(-1)!): AlertData => JSON.parse(decrypt(push.body, keys.getPrivateKey(), auth)),
    view: (data: AlertData, change: Record<string, string | number> = {}) =>
      signed("/approve/show", { request: data.request, expires: data.expires, setup: data.setup, sig: data.view, ...change }),
    decide: (data: AlertData, decision: "approved" | "denied", change: Record<string, string | number> = {}) =>
      signed("/decide", { request: data.request, decision, expires: data.expires, setup: data.setup, sig: data[decision], ...change }),
    sql: async (query: string) => (await callObject("/test/sql", query)).json() as Promise<any[]>,
  };
}

test("the encryption gives the exact result of the example in RFC 8291", () => {
  // Section 5 and Appendix A, copied on 2026-12-26 from the working group's own
  // source of the RFC, because rfc-editor.org could not be reached:
  // https://github.com/webpush-wg/webpush-encryption/blob/master/draft-ietf-webpush-encryption.md
  const pair = createECDH("prime256v1");
  pair.setPrivateKey(Buffer.from("yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw", "base64url"));
  const phone = {
    p256dh: "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4",
    auth: "BTBZMqHH6r4Tts7J_aSIgg",
  };
  const body = encryptPush(phone, "When I grow up, I want to be a watermelon", pair, Buffer.from("DGv6ra1nlYgDCS1FRnbzlw", "base64url"));
  assert.equal(Buffer.from(body).toString("base64url"), [
    "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27ml",
    "mlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPT",
    "pK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN",
  ].join(""));
  // Used for real, it never repeats: the same text looks different each time.
  assert.notDeepEqual(encryptPush(phone, "same"), encryptPush(phone, "same"));
});

test("a signature to view can never pass for an answer, nor an answer for it", () => {
  const view = signView(SECRET, "r", 1, "s");
  for (const decision of ["approved", "denied", "view", ""]) {
    for (const setup of ["s", "", undefined]) assert.equal(verifyDecision(SECRET, "r", decision, 1, view, setup), false);
    assert.notEqual(signDecision(SECRET, "r", decision, 1, "s"), view);
  }
  for (const text of ["phone view", '["phone view","s","r",1]']) assert.equal(verifyDecision(SECRET, text, "approved", 1, view), false);
});

test("a request reaches only the phone, encrypted, urgent, and for as long as it lasts", async (t) => {
  const { setUp, ask, read, pushes, logs, sql } = start(t);
  const setup = await setUp();
  const asked = await ask({}, 10);
  assert.deepEqual([asked.notification_sent, asked.notification_error], [true, undefined]);

  assert.equal(pushes.length, 1); // to Google, and nothing to ntfy
  const [{ url, headers, body }] = pushes;
  assert.equal(url, "https://fcm.googleapis.com/fcm/send/private-address");
  assert.deepEqual([headers["content-encoding"], headers.urgency], ["aes128gcm", "high"]);
  assert.ok(Number(headers.ttl) > 590 && Number(headers.ttl) <= 600, headers.ttl);
  assert.match(headers.authorization, /^vapid t=/);

  // It has what the page needs, and nothing of the action.
  const data = read();
  const [{ expires_at }] = await sql("SELECT expires_at FROM requests");
  assert.deepEqual(data, {
    request: asked.request_id, expires: expires_at, setup, view: signView(SECRET, asked.request_id, expires_at, setup),
    approved: signDecision(SECRET, asked.request_id, "approved", expires_at, setup),
    denied: signDecision(SECRET, asked.request_id, "denied", expires_at, setup),
  });
  // Nobody but the phone sees the signatures: not the push service, the agent, or the log.
  const seen = body.toString("latin1") + JSON.stringify([headers, asked, logs, await sql("SELECT * FROM events")]);
  for (const hidden of [data.view, data.approved, data.denied, "private-address"]) assert.ok(!seen.includes(hidden));
  assert.ok(!body.includes(asked.request_id));
  assert.deepEqual(await sql(NOTIFIED), [{ detail_json: JSON.stringify({ ok: true, setup }) }]);
});

test("the largest alert fits in the 4096 bytes that a push service takes", async (t) => {
  const { setUp, ask, pushes } = start(t);
  await setUp();
  // Each fills what the gate accepts. The action itself is never in the alert.
  for (const what of [{ target: "t".repeat(900), summary: "s".repeat(200) }, { params: { note: "\u202e".repeat(150) }, summary: "\u202e".repeat(200) }]) {
    assert.equal((await ask(what, 24 * 60)).notification_sent, true);
  }
  assert.equal(pushes[0].body.length, pushes[1].body.length);
  assert.ok(pushes[0].body.length < 1024, `${pushes[0].body.length}`);
});

test("a failed alert is reported in fixed words, and never goes to ntfy", { timeout: 30_000 }, async (t) => {
  let answer = async (): Promise<Response> => new Response("private-address", { status: 410 });
  // Even with ntfy's settings still there.
  const { setUp, ask, pushes, logs, sql } = start(t, { bindings: { ...CONFIG, OWNER_CREDENTIAL, ALERTS: "chrome" }, answer: () => answer() });
  const failures: [string, string | undefined][] = [];
  const failed = async (words: string, setup?: string) => {
    const { request_id, notification_sent, notification_error } = await ask();
    assert.deepEqual([notification_sent, notification_error], [false, words]);
    assert.equal((await sql(`SELECT status FROM requests WHERE id = '${request_id}'`))[0].status, "pending"); // saved all the same
    failures.push([words, setup]);
  };
  await failed("no phone is set up");
  assert.equal(pushes.length, 0);
  const setup = await setUp();
  await failed("the push service answered 410", setup);
  answer = async () => new Response(null, { status: 307, headers: { Location: "https://elsewhere.example/" } });
  await failed("the push service answered 307", setup);
  answer = () => new Promise(() => {});
  await failed("the push service did not answer in time", setup);
  assert.deepEqual(await sql(NOTIFIED), failures.map(([reason, setup]) => ({ detail_json: JSON.stringify({ ok: false, reason, setup }) })));
  assert.equal(pushes.length, 3);
  assert.ok(pushes.every(({ url }) => url.startsWith("https://fcm.googleapis.com/")));
  assert.doesNotMatch(logs.join(), /private-address|elsewhere/);
});

test("only a valid view signature gets the text, and viewing decides nothing", async (t) => {
  const { setUp, ask, read, view, decide, send, sql, pushes } = start(t);
  await setUp();
  await ask();
  await ask({ target: "another" });
  const [data, other] = pushes.map(read);
  for (let i = 0; i < 2; i++) {
    const { status, text, headers } = await view(data);
    assert.equal(status, 200);
    // Exactly what the executor would run, and no signature.
    const { now, ...shown } = JSON.parse(text);
    assert.ok(Math.abs(now - Date.now()) < 60_000); // so that the page needs no right clock
    assert.deepEqual(shown, { status: "pending", action: describeAction(action), summary: describeSummary(action), expires: data.expires });
    assert.equal(headers.get("cache-control"), "no-store");
  }
  assert.deepEqual(await sql("SELECT DISTINCT status FROM requests"), [{ status: "pending" }]);

  // The attacks: other signatures, another request, a later expiry, another setup.
  const changes: Record<string, string | number>[] = [{ sig: data.approved }, { sig: data.denied }, { sig: other.view }, { sig: "" }, { sig: "zz" }, { request: other.request },
    { expires: data.expires + 1 }, { expires: "x" }, { setup: "phone2" }, { setup: "" }, { sig: signDecision(SECRET, data.request, "view", data.expires) }];
  for (const change of changes) {
    const { status, text } = await view(data, change);
    assert.deepEqual([status, text], [403, "invalid view signature"], JSON.stringify(change));
  }
  // The signature to view does not answer.
  for (const decision of ["approved", "denied"] as const) assert.equal((await decide(data, decision, { sig: data.view })).status, 403);
  assert.equal((await decide(data, "approved", { decision: "view", sig: data.view })).status, 400);
  assert.equal((await view({ ...data, request: "nope", view: signView(SECRET, "nope", data.expires, data.setup) })).status, 404);
  // Nor does an address work, with any method, and nothing is told.
  const address = new URLSearchParams({ request: data.request, expires: String(data.expires), setup: data.setup, sig: data.view });
  assert.equal((await send(`/approve/show?${address}`)).status, 403);
  assert.equal((await send(`/approve/show?${address}`, {}, undefined, "GET")).status, 404);

  assert.deepEqual(await sql("SELECT DISTINCT status FROM requests"), [{ status: "pending" }]);
  const reasons = (await sql(REJECTED)).map(({ detail_json }) => JSON.parse(detail_json).reason);
  assert.deepEqual(reasons, [...Array(11).fill("invalid view signature"), "invalid signature", "invalid signature", "unknown decision", "invalid view signature"]);
  assert.deepEqual(await sql("SELECT place, reason, count FROM refusals WHERE place = 'approve' ORDER BY reason"),
    [{ place: "approve", reason: "known_request_invalid_view_signature", count: 12 }, { place: "approve", reason: "unknown_request", count: 1 }]);
});

test("Approve and Deny each work once, before expiry, and every other try is refused and logged", async (t) => {
  const { setUp, ask, read, view, decide, sql, pushes } = start(t);
  const setup = await setUp();
  await ask();
  await ask();
  await ask();
  const [yes, no, late] = pushes.map(read);

  assert.equal((await decide(yes, "approved", { sig: yes.denied })).status, 403); // Deny turned into Approve
  assert.equal((await decide(yes, "approved", { sig: no.approved })).status, 403); // from another request
  assert.equal((await decide(yes, "approved", { expires: yes.expires + 1 })).status, 403);
  assert.deepEqual(await decide(yes, "approved").then(({ status, text }) => [status, text]), [200, "recorded: approved"]);
  assert.deepEqual(await decide(no, "denied").then(({ status, text }) => [status, text]), [200, "recorded: denied"]);
  for (const decision of ["approved", "denied"] as const) {
    assert.equal((await decide(yes, decision)).text, "already approved");
    assert.equal((await decide(no, decision)).text, "already denied");
  }
  await sql(`UPDATE requests SET expires_at = 1 WHERE id = '${late.request}'`);
  assert.deepEqual(await decide(late, "approved").then(({ status, text }) => [status, text]), [409, "already expired"]);
  assert.deepEqual([yes, no, late].map((data) => data.setup), [setup, setup, setup]);
  assert.deepEqual(await Promise.all([yes, no, late].map(async (data) => JSON.parse((await view(data)).text).status)), ["approved", "denied", "expired"]);
  assert.deepEqual((await sql(REJECTED)).map(({ detail_json }) => detail_json), [
    ...Array(3).fill('{"reason":"invalid signature"}'),
    ...["approved", "denied", "approved", "denied", "expired"].map((status) => JSON.stringify({ reason: `already ${status}`, setup })),
  ]);
  assert.deepEqual((await sql("SELECT detail_json FROM events WHERE event = 'decided' ORDER BY seq")).map(({ detail_json }) => JSON.parse(detail_json)),
    ["approved", "denied"].map((decision) => ({ decision, via: "phone", setup })));
});

test("a phone that was replaced can neither read nor answer", async (t) => {
  const { setUp, ask, read, view, decide, sql } = start(t);
  const setup = await setUp();
  await ask();
  const data = read();
  await setUp();
  for (const { status, text } of [await view(data), await decide(data, "approved")]) assert.deepEqual([status, text], [409, "this phone setup is not active"]);
  assert.deepEqual(await sql(REJECTED), Array(2).fill({ detail_json: JSON.stringify({ reason: "this phone setup is not active", setup }) }));
  assert.deepEqual(await sql("SELECT status FROM requests"), [{ status: "pending" }]);
});

test("no other site can press a button, and a signature in an address does not count", async (t) => {
  const { setUp, ask, read, send, signed, sql } = start(t);
  await setUp();
  await ask();
  const data = read();
  const fields = { request: data.request, decision: "approved", expires: data.expires, setup: data.setup, sig: data.approved };
  const address = `/decide?${new URLSearchParams(Object.entries(fields).map(([k, v]) => [k, String(v)]))}`;
  // A form or a picture on another site can only send an address, with any body.
  assert.equal((await send(address, { Origin: "https://evil.example" }, fields)).status, 403);
  assert.equal((await send(address, {}, undefined, "GET")).status, 404);
  assert.equal((await send("/decide", {}, fields)).status, 400);
  // Its script must ask first, before Chrome sends the header. The gate never says yes.
  for (const path of ["/decide", "/approve/show"]) {
    const { status, headers } = await send(path, { Origin: "https://evil.example", "Access-Control-Request-Method": "POST", "Access-Control-Request-Headers": "authorization" }, undefined, "OPTIONS");
    assert.equal(status, 404);
    assert.equal(headers.get("access-control-allow-origin"), null);
    // Without HTTPS, others could read the signature on the way.
    assert.deepEqual(await signed(path, fields, "http://gate.example").then(({ status, text }) => [status, text]), [403, "use HTTPS"]);
  }
  assert.deepEqual(await sql("SELECT status FROM requests"), [{ status: "pending" }]);
  assert.ok((await sql(REJECTED)).some(({ detail_json }) => detail_json === '{"reason":"not_https","covers_rest_of_day":true}'));
});

test("once Chrome is chosen, ntfy's links stop working", async (t) => {
  const { setUp, ask, read, send, sql } = start(t, { bindings: { ...CONFIG, OWNER_CREDENTIAL, ALERTS: "chrome" } });
  await setUp();
  await ask();
  const { request, expires } = read();
  const press = (sig: string) => send(`/decide?${new URLSearchParams({ request, decision: "approved", expires: String(expires), sig })}`);
  const old = await press(signDecision(SECRET, request, "approved", expires));
  assert.deepEqual([old.status, old.text], [409, "ntfy links no longer work"]);
  assert.equal((await press("00")).status, 403);
  assert.deepEqual(await sql("SELECT status FROM requests"), [{ status: "pending" }]);
  assert.deepEqual((await sql(REJECTED)).map(({ detail_json }) => detail_json), ['{"reason":"ntfy links no longer work"}', '{"reason":"invalid signature"}']);
});

test("until Chrome is chosen, requests go to ntfy, even with a phone set up", async (t) => {
  for (const extra of [{}, { ALERTS: "ntfy" }] as Record<string, string>[]) {
    const { setUp, ask, pushes, send, sql } = start(t, { bindings: { ...CONFIG, OWNER_CREDENTIAL, ...extra } });
    await setUp();
    assert.equal((await ask()).notification_sent, true);
    assert.deepEqual(pushes.map(({ url }) => url), ["https://ntfy.example/"]);
    const { actions } = JSON.parse(pushes[0].body.toString());
    assert.equal((await send(actions[0].url.slice(GATE.length))).status, 200);
    assert.deepEqual(await sql(NOTIFIED), [{ detail_json: '{"ok":true}' }]);
  }
});

test("the page's files hold no secret, load nothing from outside, and are never stored or framed", async (t) => {
  const { send, signed } = start(t);
  for (const [path, type] of [["/approve", "text/html"], ["/approve.js", "text/javascript"], ["/approve.css", "text/css"]]) {
    const { status, text, headers } = await send(path, {}, undefined, "GET");
    assert.equal(status, 200, path);
    assert.equal(headers.get("content-type"), `${type}; charset=utf-8`);
    assert.equal(headers.get("cache-control"), "no-store");
    assert.equal(headers.get("x-frame-options"), "DENY");
    assert.equal(headers.get("cross-origin-opener-policy"), "same-origin"); // no other site keeps a handle on it
    assert.match(headers.get("content-security-policy")!, /^default-src 'none'; script-src 'self';.* style-src 'self';.* frame-ancestors 'none'$/);
    assert.doesNotMatch(text, /https?:|innerHTML|insertAdjacent|document\.write|caches|localStorage|sessionStorage|indexedDB|location|history/i);
    assert.equal((await send(path)).status, 404);
  }
  // Without the owner's credential there is no phone, so there is no page.
  const closed = start(t, { bindings: CONFIG });
  for (const path of ["/approve", "/approve.js", "/approve.css"]) assert.equal((await closed.send(path, {}, undefined, "GET")).status, 404);
  assert.equal((await closed.send("/approve/show")).status, 404);
  assert.equal((await signed("/approve/show", {})).status, 403);
});

// A stand-in for the phone: its alerts, its pages, and the gate's real service
// worker and page script. The parts that a browser does were also tried by hand
// in Chromium.
async function phoneOf(gate: ReturnType<typeof start>) {
  const files = await Promise.all(["/setup-worker.js", "/approve.js"].map(async (path) => (await gate.send(path, {}, undefined, "GET")).text));
  let shown: { title: string; body: string; data: AlertData; close(): void }[] = [];
  const pages: Page[] = [];
  const network = { answer: null as null | (() => Promise<Response>), addresses: [] as string[] };
  const registration = {
    showNotification: async (title: string, { body, tag, data }: { body: string; tag?: string; data: AlertData }) => {
      shown = shown.filter((alert) => (alert as { tag?: string }).tag !== tag);
      const alert = { title, body, tag, data, close: () => { shown = shown.filter((other) => other !== alert); } };
      shown.push(alert);
    },
    getNotifications: async () => shown,
  };
  const element = (): any => ({ textContent: "", hidden: false, disabled: false, children: [] as any[],
    replaceChildren(...items: any[]) { this.children = items; }, append(...items: any[]) { this.children.push(...items); } });

  class Page {
    url = `${GATE}/approve`;
    focused = 0;
    private listeners: Record<string, () => void> = {};
    private timers = new Map<number, { at: number; run: () => void }>();
    private passed = 0;
    private now = () => Date.now() + this.passed;
    private listener: any = { onmessage: null, getRegistration: async () => registration };
    find = Object.fromEntries(["request", "action", "summary", "expires", "buttons", "approved", "denied", "status", "again", "others", "earlier"].map((id) => [id, element()]));
    constructor(private inFront = true) {
      pages.push(this);
      const page = this;
      const listen = (name: string, run: () => void) => { this.listeners[name] = run; };
      let last = 0;
      runInNewContext(files[1], {
        document: { getElementById: (id: string) => this.find[id], createElement: element, addEventListener: listen,
          get visibilityState() { return page.inFront ? "visible" : "hidden"; }, hasFocus: () => this.inFront },
        addEventListener: listen,
        // The clock of the phone. It goes on by itself, but its timers run only in pass().
        Date: class extends Date { static now() { return page.now(); } },
        setTimeout: (run: () => void, ms: number) => { this.timers.set(++last, { at: this.now() + ms, run }); return last; },
        clearTimeout: (id: number) => { this.timers.delete(id); },
        navigator: { serviceWorker: this.listener },
        URLSearchParams, AbortSignal,
        fetch: async (path: string, { method, headers }: { method: string; headers: Record<string, string> }) => {
          network.addresses.push(path);
          return network.answer ? network.answer() : gate.mf.dispatchFetch(`${GATE}${path}`, { method, headers });
        },
      });
    }
    // Chrome keeps a message until the page's script has run.
    postMessage(data: unknown) { setImmediate(() => this.listener.onmessage({ data: structuredClone(data) })); }
    async focus() { this.focused++; if (!this.inFront) this.bring(true); }
    // The owner, or another site, covers this page or brings it back.
    bring(inFront: boolean) {
      this.inFront = inFront;
      this.listeners.visibilitychange?.();
      this.listeners[inFront ? "focus" : "blur"]?.();
    }
    sleep(ms: number) { this.passed += ms; }
    pass(ms: number) {
      this.sleep(ms);
      for (const [id, { at, run }] of [...this.timers]) if (at <= this.now() && this.timers.delete(id)) run();
    }
    get ready() { return !this.find.approved.disabled && !this.find.denied.disabled; }
    // What an owner does, who looks before pressing.
    async press(decision: "approved" | "denied") {
      this.pass(1000);
      assert.equal(this.find[decision].disabled, false);
      await this.find[decision].onclick();
    }
    get status() { return this.find.status.textContent as string; }
    get text() { return this.find.action.children.map((line: any) => line.textContent).join("\n") as string; }
    async until(pattern: RegExp) {
      for (let i = 0; !pattern.test(this.status); i++) {
        assert.ok(i < 300, `the page never said ${pattern}, but: ${this.status}`);
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    }
  }
  const run: Record<string, (event: any) => void> = {};
  runInNewContext(files[0], { URL, self: {
    addEventListener: (name: string, listener: (event: any) => void) => { run[name] = listener; },
    registration,
    clients: { matchAll: async () => pages, openWindow: async (path: string) => { assert.equal(path, "/approve"); return new Page(); } },
  } });
  const dispatch = async (name: string, event: object) => {
    let work: Promise<unknown> | undefined;
    run[name]({ ...event, waitUntil: (promise: Promise<unknown>) => { work = promise; } });
    await work;
  };
  return {
    pages, network,
    alerts: () => shown,
    close: () => { pages.length = 0; },
    reload: (inFront = true) => { pages.length = 0; return new Page(inFront); },
    receive: (data: AlertData) => dispatch("push", { data: { json: () => JSON.parse(JSON.stringify(data)) } }),
    tap: async (request: string) => {
      await dispatch("notificationclick", { notification: shown.find(({ data }) => data.request === request) });
      return pages.at(-1)!;
    },
  };
}

test("tapping the alert opens the page with the whole request, and the answer is recorded once", async (t) => {
  const gate = start(t);
  await gate.setUp();
  const { request_id } = await gate.ask();
  const phone = await phoneOf(gate);
  await phone.receive(gate.read());
  const [{ title, body }] = phone.alerts();
  assert.equal(title, "Phone gate: a request is waiting");
  assert.equal(body, `You can answer until ${new Date(gate.read().expires).toLocaleString()}.`);
  assert.doesNotMatch(title + body, /rm|files|server|listing/); // the page shows that, in full

  const page = await phone.tap(request_id);
  await page.until(/^Nothing is decided/);
  assert.equal(page.text, 'rm -rf "my files"\nType: "run_command"\nTarget: "server"');
  assert.deepEqual(page.find.summary.children.map((line: any) => line.textContent), ['Agent says: "Just listing"']);
  assert.match(page.find.expires.textContent, /^Expires: .*\d/);
  assert.equal(phone.alerts().length, 1); // it stays until there is an answer
  assert.deepEqual(await gate.sql("SELECT status FROM requests"), [{ status: "pending" }]);

  await page.press("approved");
  assert.equal(page.status, "Recorded: APPROVED.");
  assert.equal(page.find.buttons.hidden, true);
  assert.equal(phone.alerts().length, 0);
  assert.deepEqual(await gate.sql("SELECT status FROM requests"), [{ status: "approved" }]);
  assert.deepEqual(new Set(phone.network.addresses), new Set(["/approve/show", "/decide"])); // no signature in any
});

test("the page finds the alert again after a reload, and says so when there is none", async (t) => {
  const gate = start(t);
  await gate.setUp();
  await gate.ask();
  const phone = await phoneOf(gate);
  await phone.reload().until(/^There is no alert to show/);
  await phone.receive(gate.read()); // a page that is open sees it come
  await phone.pages[0].until(/^Nothing is decided/);
  const page = phone.reload();
  await page.until(/^Nothing is decided/);
  await gate.sql("UPDATE requests SET expires_at = 1");
  await page.press("approved");
  assert.match(page.status, /^This press changed nothing: already expired\. It expired without an answer/);
  assert.equal(phone.alerts().length, 0);
});

test("with several requests, each one is shown alone, and a late answer is not lost", async (t) => {
  const gate = start(t);
  await gate.setUp();
  const phone = await phoneOf(gate);
  const asked = [];
  for (const target of ["one", "two", "three"]) {
    asked.push((await gate.ask({ target })).request_id);
    await phone.receive(gate.read());
  }
  const page = phone.reload();
  await page.until(/^Several requests/);
  assert.equal(page.find.others.children.length, 3);

  assert.equal(await phone.tap(asked[0]), page); // the open page, not a second one
  assert.equal(page.focused, 1);
  await page.until(/^Nothing is decided/);
  assert.match(page.text, /Target: "one"/);
  assert.equal(page.find.others.children.length, 2);

  // The owner opens "two" while the answer to "one" is on its way.
  let fail = (_: Error) => {};
  phone.network.answer = () => new Promise((_, reject) => { fail = reject; });
  const press = page.press("approved");
  phone.network.answer = null;
  await phone.tap(asked[1]);
  await page.until(/^Nothing is decided/);
  assert.match(page.text, /Target: "two"/);
  // Tapping the alert of "one" now says why "two" stays.
  await phone.tap(asked[0]);
  await page.until(/was still being sent\. .* This page still shows another request\.$/);
  assert.match(page.text, /Target: "two"/);
  fail(new Error("offline"));
  await press;
  assert.match(page.find.earlier.children[0].textContent, /The gate did not answer, so it may not have your answer/);
  await page.press("denied"); // still answers "two"
  assert.equal(page.status, "Recorded: DENIED. It will not run.");
  assert.deepEqual((await gate.sql("SELECT target, status FROM requests ORDER BY rowid")).map(({ target, status }) => `${target} ${status}`),
    ["one pending", "two denied", "three pending"]);
  assert.equal(page.find.others.children.length, 2);
  await page.find.others.children[0].onclick();
  assert.match(page.text, /Target: "one"/);
});

test("a press that fails is shown, and can be tried again", async (t) => {
  const gate = start(t);
  await gate.setUp();
  const { request_id } = await gate.ask();
  const phone = await phoneOf(gate);
  await phone.receive(gate.read());
  phone.network.answer = async () => { throw new TypeError("offline"); };
  const page = await phone.tap(request_id);
  await page.until(/^The gate did not answer/);
  assert.deepEqual([page.find.request.hidden, page.find.again.hidden], [true, false]); // nothing to press without the text
  phone.network.answer = null;
  await page.find.again.onclick();
  await page.until(/^Nothing is decided/);

  for (const [answer, says] of [
    [async () => new Response("the gate is busy", { status: 503 }), /^NOT RECORDED: the gate is busy \(status 503\)\.$/],
    [async () => { throw new TypeError("offline"); }, /^The gate did not answer, so it may not have your answer/],
  ] as const) {
    phone.network.answer = answer;
    await page.press("approved");
    assert.match(page.status, says);
    page.pass(1000);
    assert.deepEqual([page.find.buttons.hidden, page.ready, phone.alerts().length], [false, true, 1]);
  }
  // The answer did arrive, but the phone never heard so. The page tells the truth.
  phone.network.answer = async () => { await gate.decide(gate.read(), "approved"); throw new TypeError("offline"); };
  await page.press("approved");
  phone.network.answer = null;
  await page.press("denied");
  assert.equal(page.status, "This press changed nothing: already approved. Recorded: APPROVED.");
  assert.equal(phone.alerts().length, 0);

  // If the gate refuses to show a request, there is nothing to press.
  const refused = await gate.ask();
  await phone.receive({ ...gate.read(), view: "00" });
  await (await phone.tap(refused.request_id)).until(/^The gate refused to show the request: invalid view signature \(status 403\)/);
  assert.equal(page.find.request.hidden, true);
});

// Another site can put this page under the second tap of a double tap, so a
// press counts only once the request has been in front of the owner for a second.
test("a press counts only after the request was in front for a second without a break", async (t) => {
  const gate = start(t);
  await gate.setUp();
  await gate.ask();
  const phone = await phoneOf(gate);
  await phone.receive(gate.read());
  const ignored = async (page: ReturnType<typeof phone.reload>, when: string) => {
    assert.deepEqual([page.find.approved.disabled, page.find.denied.disabled], [true, true], when);
    await page.find.approved.onclick();
    await page.find.denied.onclick();
    assert.ok(!phone.network.addresses.includes("/decide"), when);
  };
  const page = phone.reload();
  await page.until(/^Nothing is decided/);
  await ignored(page, "right after showing");
  page.pass(900);
  await ignored(page, "too early");
  page.pass(100);
  assert.ok(page.ready);
  page.bring(false);
  await ignored(page, "covered");
  page.pass(5000);
  page.bring(true);
  await ignored(page, "just uncovered");
  page.pass(900);
  page.bring(false);
  page.bring(true);
  page.pass(900);
  await ignored(page, "two halves are not a whole");
  page.pass(100);
  assert.ok(page.ready);

  // Loaded behind another tab, and then shown.
  const behind = phone.reload(false);
  await behind.until(/^Nothing is decided/);
  behind.pass(5000);
  await ignored(behind, "never seen");
  behind.bring(true);
  await ignored(behind, "just seen");

  // A press on its way stays the only one, even if the owner looks away.
  let fail = (_: Error) => {};
  behind.pass(1000);
  phone.network.answer = () => new Promise((_, reject) => { fail = reject; });
  const press = behind.find.approved.onclick();
  behind.bring(false);
  behind.bring(true);
  behind.pass(1000);
  assert.equal(behind.ready, false);
  fail(new Error("offline"));
  await press;
  assert.deepEqual(await gate.sql("SELECT status FROM requests"), [{ status: "pending" }]);
});

test("a double tap on another request's button cannot answer it", async (t) => {
  const gate = start(t);
  await gate.setUp();
  const phone = await phoneOf(gate);
  for (const target of ["one", "two"]) {
    await gate.ask({ target });
    await phone.receive(gate.read());
  }
  const page = phone.reload();
  await page.until(/^Several requests/);
  await page.find.others.children[0].onclick();
  page.pass(1000);
  assert.ok(page.ready);
  const second = page.find.others.children[0].onclick();
  assert.equal(page.ready, false);
  await second;
  await page.find.approved.onclick();
  assert.match(page.text, /Target: "two"/);
  assert.ok(!phone.network.addresses.includes("/decide"));
  await page.press("denied");
  assert.deepEqual((await gate.sql("SELECT status FROM requests ORDER BY rowid")).map(({ status }) => status), ["pending", "denied"]);
});

test("when the request expires, the open page says so and takes no press", async (t) => {
  const gate = start(t);
  await gate.setUp();
  await gate.ask();
  const phone = await phoneOf(gate);
  await phone.receive(gate.read());
  const page = phone.reload();
  page.pass(-3_600_000); // a phone whose clock is wrong
  await page.until(/^Nothing is decided/);
  page.pass(29 * 60_000);
  assert.ok(page.ready);
  await gate.sql("UPDATE requests SET expires_at = 1"); // the gate's clock goes on too
  page.pass(60_000);
  assert.equal(page.ready, false);
  await page.until(/^The time to answer is over\. It expired without an answer, so it will not run\.$/);
  assert.equal(page.find.buttons.hidden, true);
  assert.equal(phone.alerts().length, 0);
  assert.ok(!phone.network.addresses.includes("/decide"));

  // Time also passes while the phone sleeps and its timers stand still.
  await gate.ask();
  await phone.receive(gate.read());
  const asleep = phone.reload();
  await asleep.until(/^Nothing is decided/);
  phone.network.answer = async () => { throw new TypeError("offline"); };
  asleep.bring(false);
  asleep.sleep(31 * 60_000);
  asleep.bring(true);
  await asleep.until(/^The time to answer is over\. The gate did not answer/);
  assert.equal(asleep.find.request.hidden, true);
});
