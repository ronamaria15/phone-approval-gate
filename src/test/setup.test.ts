import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createECDH, createPublicKey, randomBytes, verify } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import type { ApprovalRequest } from "../approvals.js";
import { signDecision } from "../sign.js";
import { unfinishedBody } from "./helpers.js";
import { CONFIG, REQUEST_CREDENTIAL, SPEND_CREDENTIAL, simulate } from "./simulator.js";

// Setting up the owner's one phone (ADR 0009 and ADR 0011).
const GATE = "https://gate.example";
const OWNER_CREDENTIAL = "o".repeat(32);
const PUSH = "https://fcm.googleapis.com/fcm/send/private-address";
const PAGES = ["/setup", "/setup.js", "/setup-worker.js", "/setup.webmanifest", "/setup-icon-192.png", "/setup-icon-512.png"];
const CALLS = ["/setup/list", "/setup/save"];
const REFUSALS = "SELECT place, reason, count FROM refusals ORDER BY place, reason";
const bearer = (credential: string) => ({ Authorization: `Bearer ${credential}` });
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// What Chrome would give the page, for a phone called `name`.
function subscription(name = "private-address") {
  const p256dh = createECDH("prime256v1").generateKeys().toString("base64url");
  return { endpoint: `https://fcm.googleapis.com/fcm/send/${name}`, keys: { p256dh, auth: randomBytes(16).toString("base64url") } };
}

interface Push { url: string; method: string; headers: Record<string, string>; body: string }
interface Answer { publicKey: string; setups: { id: string; at: number; active: boolean }[]; replaced?: { id: string; at: number } | null; alert?: string }

function start(t: TestContext, { bindings = { ...CONFIG, OWNER_CREDENTIAL }, answer = async () => new Response(null, { status: 201 }), dataDir }:
  { bindings?: Record<string, string>; answer?: (push: Push) => Promise<Response>; dataDir?: string } = {}) {
  const pushes: Push[] = [];
  const replies: string[] = [];
  const { mf, callObject, logs } = simulate("test", {
    bindings,
    dataDir,
    outbound: async (request) => {
      const { url, method, headers } = request as unknown as { url: string; method: string; headers: Headers };
      const push = { url, method, headers: Object.fromEntries(headers), body: await request.text() };
      pushes.push(push);
      return answer(push);
    },
  });
  t.after(() => mf.dispose());
  const credential = bindings.OWNER_CREDENTIAL ?? OWNER_CREDENTIAL;
  const call = async (path: string, { method = "POST", headers = bearer(credential) as Record<string, string>, body = undefined as unknown, origin = GATE } = {}) => {
    const res = await mf.dispatchFetch(`${origin}${path}`, { method, headers, body: typeof body === "object" ? JSON.stringify(body) : body as string | undefined });
    const text = await res.text();
    replies.push(text, JSON.stringify([...res.headers]));
    return { status: res.status, text, headers: res.headers };
  };
  const good = async (path: string, body?: unknown): Promise<Answer> => {
    const res = await call(path, { body });
    assert.equal(res.status, 200, res.text);
    return JSON.parse(res.text);
  };
  return {
    mf, pushes, logs, replies, call,
    save: (body: unknown = subscription()) => call("/setup/save", { body }),
    setUp: (name?: string) => good("/setup/save", subscription(name)),
    list: () => good("/setup/list"),
    create: async () => (await callObject("/test/create", JSON.stringify({ type: "t", target: "t", params: {}, summary: "s" }))).json() as Promise<ApprovalRequest>,
    // Presses a button that was signed for this setup, or for none, as ntfy's are.
    press: async (request: ApprovalRequest, setup?: string, { signedFor = setup as string | null | undefined, decision = "approved" } = {}) => {
      const params = new URLSearchParams({ request: request.id, decision, expires: String(request.expiresAt),
        sig: signDecision(CONFIG.WEBHOOK_SECRET, request.id, decision, request.expiresAt, signedFor ?? undefined) });
      if (setup === undefined) return (await call(`/decide?${params}`, { headers: {} })).status;
      params.set("setup", setup);
      return (await call("/decide", { headers: { Authorization: `Signed ${params}` } })).status;
    },
    kept: async () => (await callObject("/test/kept")).json() as Promise<{ done: boolean }[]>, // work that outlives its caller
    sql: async (query: string) => (await callObject("/test/sql", query)).json() as Promise<any[]>,
  };
}

function folder(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "setup-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("the owner's credential sets up a phone, which gets one empty alert signed by the gate", async (t) => {
  const { list, setUp, pushes, logs, replies, sql } = start(t);
  const before = await list();
  assert.deepEqual(before.setups, []);
  assert.equal(pushes.length, 0);

  const began = Date.now();
  const saved = await setUp();
  assert.equal(saved.replaced, null);
  assert.equal(saved.alert, "fcm.googleapis.com accepted the test alert (status 201). It should show on this phone within a minute.");
  assert.equal(saved.publicKey, before.publicKey);
  assert.equal(saved.setups.length, 1);
  assert.equal(saved.setups[0].active, true);
  assert.ok(Math.abs(saved.setups[0].at - began) < 10_000);
  assert.deepEqual((await list()).setups, saved.setups);

  assert.equal(pushes.length, 1);
  const [{ url, method, headers, body }] = pushes;
  assert.deepEqual([url, method, body], [PUSH, "POST", ""]); // empty, so it can hold nothing from a request
  assert.deepEqual([headers.urgency, headers.ttl], ["high", "3600"]);
  // The token is signed with the gate's own key, for this push service only.
  const [, token, key] = /^vapid t=([-\w.]+), k=([-\w]+)$/.exec(headers.authorization)!;
  assert.equal(key, before.publicKey);
  const raw = Buffer.from(key, "base64url");
  assert.equal(raw.length, 65);
  const [header, claims, signature] = token.split(".");
  const publicKey = createPublicKey({ format: "jwk", key: { kty: "EC", crv: "P-256", x: raw.subarray(1, 33).toString("base64url"), y: raw.subarray(33).toString("base64url") } });
  assert.ok(verify("sha256", Buffer.from(`${header}.${claims}`), { key: publicKey, dsaEncoding: "ieee-p1363" }, Buffer.from(signature, "base64url")));
  const read = (part: string) => JSON.parse(Buffer.from(part, "base64url").toString());
  assert.deepEqual(read(header), { typ: "JWT", alg: "ES256" });
  const { aud, sub, exp } = read(claims);
  assert.deepEqual([aud, sub], ["https://fcm.googleapis.com", GATE]);
  assert.ok(exp > Date.now() / 1000 + 600 && exp < Date.now() / 1000 + 24 * 3600);

  // Nobody is shown the address, the phone's keys, or the gate's private key.
  const [row] = await sql("SELECT endpoint, p256dh, auth, seal FROM phone_setups");
  const [{ private_key }] = await sql("SELECT private_key FROM push_key");
  assert.equal(row.endpoint, PUSH);
  assert.match(logs.join("\n"), /accepted/); // so an empty capture cannot pass
  const seen = [...replies, ...logs].join("\n");
  for (const value of ["private-address", row.p256dh, row.auth, row.seal, private_key, OWNER_CREDENTIAL]) assert.ok(!seen.includes(value), value);
  // Nor is the secret itself anywhere in the database.
  assert.ok(!JSON.stringify([row, private_key]).includes(OWNER_CREDENTIAL));
});

test("a wrong secret is refused, logged, and counted, and sets up nothing", async (t) => {
  const { call, pushes, sql } = start(t);
  const attempts: Record<string, string>[] = [
    {}, bearer("x".repeat(32)), bearer(OWNER_CREDENTIAL.slice(1)), bearer(`${OWNER_CREDENTIAL}o`), { Authorization: OWNER_CREDENTIAL },
    bearer(REQUEST_CREDENTIAL), bearer(SPEND_CREDENTIAL), // Claude's credential and the executor's
    bearer(CONFIG.WEBHOOK_SECRET), bearer(CONFIG.NTFY_TOPIC),
  ];
  for (const path of CALLS) {
    for (const headers of attempts) {
      const res = await call(path, { headers, body: subscription() });
      assert.deepEqual([res.status, res.text], [401, "missing or wrong credential"], `${path} ${JSON.stringify(headers)}`);
    }
    // In the address or the body, it could end up in a log, so it does not count.
    assert.equal((await call(`${path}?access_token=${OWNER_CREDENTIAL}`, { headers: {}, body: { ...subscription(), secret: OWNER_CREDENTIAL } })).status, 401);
    assert.equal((await call(path, { method: "GET", headers: {} })).status, 401);
    assert.equal((await call(path, { method: "GET" })).status, 405);
  }
  // The owner's credential opens nothing else.
  for (const path of ["/mcp", "/spend"]) assert.equal((await call(path, { body: {} })).status, 401);
  assert.equal((await call("/decide?request=x&decision=approved&expires=1&sig=00")).status, 403);

  assert.equal(pushes.length, 0);
  assert.deepEqual(await sql("SELECT * FROM phone_setups"), []);
  assert.deepEqual(await sql(REFUSALS), [
    { place: "decide", reason: "invalid_signature", count: 1 },
    { place: "mcp", reason: "other_credential", count: 1 },
    { place: "setup", reason: "missing_credential", count: 6 },
    { place: "setup", reason: "other_credential", count: 4 },
    { place: "setup", reason: "wrong_credential", count: 12 },
    { place: "setup", reason: "wrong_method", count: 2 },
    { place: "spend", reason: "other_credential", count: 1 },
  ]);
});

test("a stranger's flood is limited, its body is never read, and the owner still gets through", { timeout: 60_000 }, async (t) => {
  const { mf, call, save } = start(t);
  assert.equal((await mf.dispatchFetch(`${GATE}/setup/save`, { method: "POST", body: unfinishedBody(t, 1) as never, duplex: "half" })).status, 401);
  const statuses = [];
  for (let i = 0; i < 110; i++) statuses.push((await call("/setup/save", { headers: {} })).status);
  assert.deepEqual(statuses, [...Array(99).fill(401), ...Array(11).fill(429)]);
  assert.equal((await save()).status, 200);
});

test("the credential is refused over plain HTTP, and stands out in the log", async (t) => {
  const { call, pushes, sql } = start(t);
  const origin = "http://gate.example";
  for (const path of [...CALLS, ...PAGES]) {
    const method = PAGES.includes(path) ? "GET" : "POST";
    const res = await call(path, { origin, method, body: method === "POST" ? subscription() : undefined });
    assert.deepEqual([res.status, res.text], [403, "use HTTPS"], path);
  }
  assert.equal((await call("/setup", { origin, method: "GET", headers: {} })).status, 403);
  // At any other address, it is just as exposed.
  for (const path of ["/mcp", "/spend", "/decide"]) assert.equal((await call(path, { origin })).status, 403);
  assert.equal(pushes.length, 0);
  assert.deepEqual(await sql("SELECT * FROM phone_setups"), []);
  assert.deepEqual(await sql(REFUSALS), [
    { place: "decide", reason: "exposed_credential", count: 1 },
    { place: "mcp", reason: "exposed_credential", count: 1 },
    { place: "setup", reason: "exposed_credential", count: 8 },
    { place: "setup", reason: "not_https", count: 1 },
    { place: "spend", reason: "exposed_credential", count: 1 },
  ]);
});

test("only an allowed push host and well-formed keys are saved", async (t) => {
  const { save, pushes, sql, logs } = start(t);
  const valid = subscription();
  const hosts = [
    "https://evil.example/private-address", "http://fcm.googleapis.com/x", "https://fcm.googleapis.com:8443/x",
    "https://fcm.googleapis.com.evil.example/x", "https://evil.example/fcm.googleapis.com", "https://x.fcm.googleapis.com/x",
    "https://fcm.googleapis.com@evil.example/x", "https://user:pass@fcm.googleapis.com/x", "https://fcm.googleapis.com./x",
    "https://127.0.0.1/x", "https://gate.example/decide", "file:///etc/passwd",
  ];
  for (const endpoint of hosts) {
    const res = await save({ ...valid, endpoint });
    // The answer never repeats the address. The page itself shows the host.
    assert.deepEqual([res.status, res.text], [400, "the gate does not send to this push host"], endpoint);
  }
  const withKeys = (change: object) => ({ ...valid, keys: { ...valid.keys, ...change } });
  const offCurve = Buffer.from(valid.keys.p256dh, "base64url");
  offCurve[64] ^= 1;
  const bad = [
    "", "not json", "null", {}, { ...valid, endpoint: "nonsense" }, { ...valid, endpoint: 1 }, { ...valid, endpoint: `${PUSH}${"x".repeat(2048)}` },
    { ...valid, keys: undefined }, withKeys({ auth: undefined }), withKeys({ auth: "" }), withKeys({ auth: randomBytes(15).toString("base64url") }),
    withKeys({ auth: `${valid.keys.auth}==` }), withKeys({ p256dh: "" }), withKeys({ p256dh: randomBytes(65).toString("base64url") }),
    withKeys({ p256dh: valid.keys.p256dh.slice(2) }), withKeys({ p256dh: offCurve.toString("base64url") }),
  ];
  for (const body of bad) {
    const res = await save(body);
    assert.deepEqual([res.status, res.text], [400, "bad request"], JSON.stringify(body));
  }
  assert.equal((await save(JSON.stringify(valid) + " ".repeat(32 * 1024))).status, 413);
  assert.equal(pushes.length, 0);
  assert.deepEqual(await sql("SELECT * FROM phone_setups"), []);
  assert.deepEqual(await sql(REFUSALS), [
    { place: "setup", reason: "bad_request", count: bad.length },
    { place: "setup", reason: "push_host_not_allowed", count: hosts.length },
    { place: "setup", reason: "too_large", count: 1 },
  ]);
  assert.doesNotMatch(logs.join("\n"), /evil|private-address/);
});

test("simultaneous setups leave exactly one phone active, and one push key", async (t) => {
  const { list, setUp, create, press, sql } = start(t);
  const keys = await Promise.all(Array.from({ length: 10 }, list)); // each one would make the key if there were none
  assert.equal(new Set(keys.map((answer) => answer.publicKey)).size, 1);
  assert.equal((await sql("SELECT * FROM push_key")).length, 1);

  const saved = await Promise.all(Array.from({ length: 10 }, (_, i) => setUp(`phone-${i}`)));
  // Each one replaced a different setup, so they happened one after another.
  assert.equal(new Set(saved.map(({ replaced }) => replaced?.id)).size, 10);
  const { setups } = await list();
  assert.deepEqual(setups.map(({ active }) => active), [true, ...Array(9).fill(false)]); // the newest is first
  assert.deepEqual((await sql("SELECT id FROM phone_setups ORDER BY number DESC")).map(({ id }) => id), setups.map(({ id }) => id));

  const request = await create();
  for (const { id } of setups.slice(1)) assert.equal(await press(request, id), 409);
  assert.equal(await press(request, setups[0].id), 200);
});

test("a replaced phone is told, and its signatures are refused and logged", async (t) => {
  let oldAnswer = async () => new Response(null, { status: 201 });
  const { setUp, create, press, pushes, sql, logs } = start(t, { answer: (push) => push.url.endsWith("old") ? oldAnswer() : Promise.resolve(new Response(null, { status: 201 })) });
  const old = await setUp("old");
  const request = await create();
  const saved = await setUp("new");
  assert.deepEqual(saved.replaced, { id: old.setups[0].id, at: old.setups[0].at });
  assert.deepEqual(pushes.map(({ url }) => url.split("/").at(-1)).slice(1).sort(), ["new", "old"]);
  assert.ok(pushes.every(({ body }) => body === ""));

  // Signed while the old phone was active, and used after.
  const [now, before] = saved.setups;
  assert.equal(await press(request, before.id), 409);
  assert.deepEqual(await sql("SELECT status FROM requests"), [{ status: "pending" }]);
  // Naming the new phone, or none, does not help: the signature names the old one.
  assert.equal(await press(request, now.id, { signedFor: before.id }), 403);
  assert.equal(await press(request, undefined, { signedFor: before.id }), 403);
  assert.equal(await press(request, "", { signedFor: before.id }), 403);
  // Nor can an ntfy signature pass for a phone's.
  assert.equal(await press(request, now.id, { signedFor: null }), 403);
  assert.equal(await press(request, now.id), 200);
  assert.deepEqual(await sql("SELECT event, detail_json FROM events WHERE event <> 'requested' ORDER BY seq"), [
    { event: "rejected", detail_json: JSON.stringify({ reason: "this phone setup is not active", setup: before.id }) },
    ...Array(4).fill({ event: "rejected", detail_json: '{"reason":"invalid signature"}' }),
    { event: "decided", detail_json: JSON.stringify({ decision: "approved", via: "phone", setup: now.id }) },
  ]);

  // Telling the old phone is best effort. Failing, or no answer, stops nothing.
  for (const fail of [async () => new Response("private-address", { status: 410 }), () => new Promise<Response>(() => {})]) {
    await setUp("old");
    oldAnswer = fail;
    const next = await setUp("new");
    assert.match(next.alert!, /accepted the test alert/);
    assert.equal(next.setups[0].active, true);
    oldAnswer = async () => new Response(null, { status: 201 });
  }
  assert.match(logs.join("\n"), /replaced phone: .*status 410[^]*replaced phone: .*TimeoutError/);
  assert.doesNotMatch(logs.join("\n"), /private-address|fcm\/send/);
});

test("the warning to a replaced phone does not depend on the caller staying", async (t) => {
  // A thief could save his phone and hang up at once.
  const held: Record<string, () => void> = {};
  const { setUp, kept, pushes } = start(t, { answer: ({ url }) => new Promise((resolve) => {
    held[url.split("/").at(-1)!] = () => resolve(new Response(null, { status: 201 }));
  }) });
  const until = async (ready: () => boolean | Promise<boolean>) => {
    for (let i = 0; !(await ready()); i++) {
      assert.ok(i < 90, "it did not happen in time");
      await pause(10);
    }
  };
  const first = setUp("owner");
  await until(() => "owner" in held);
  held.owner();
  await first;
  delete held.owner;

  const second = setUp("thief");
  await until(() => "thief" in held && "owner" in held);
  assert.deepEqual(await kept(), [{ done: true }, { done: false }]); // handed over while both still wait
  held.thief();
  await pause(100);
  assert.deepEqual(await kept(), [{ done: true }, { done: false }]); // it covers the owner's warning too
  held.owner();
  await second;
  await until(async () => (await kept())[1].done);
  assert.equal(pushes.length, 3);
});

test("changing the secret stops the phone, its signatures, and any fallback to an older one", async (t) => {
  const dataDir = folder(t);
  const first = start(t, { dataDir });
  const { publicKey } = await first.list();
  await first.setUp("one");
  const { setups: [phone] } = await first.setUp("two");
  const request = await first.create();
  await first.mf.dispose();

  const changed = { ...CONFIG, OWNER_CREDENTIAL: "n".repeat(32) };
  const second = start(t, { dataDir, bindings: changed });
  assert.equal(await second.press(request, phone.id), 409);
  assert.equal((await second.call("/setup/list", { headers: bearer(OWNER_CREDENTIAL) })).status, 401);
  const listed = await second.list();
  assert.deepEqual(listed.setups.map(({ active }) => active), [false, false]); // both are still listed
  assert.equal(listed.publicKey, publicKey); // the key outlives a restart
  const { setups: [renewed], replaced } = await second.setUp("three");
  assert.equal(replaced, null); // nothing was active, so nothing was replaced
  assert.equal(second.pushes.length, 1); // and nobody else was told
  await second.mf.dispose();

  // The old secret comes back, for example with an old version. The newest
  // setup is not its own, so no phone is active: it never goes back to "two".
  const third = start(t, { dataDir });
  assert.deepEqual((await third.list()).setups.map(({ active }) => active), [false, false, false]);
  for (const { id } of [renewed, phone]) assert.equal(await third.press(request, id), 409);
  await third.mf.dispose();

  // Without the secret, no phone is active either, and ntfy's buttons still work.
  const none = start(t, { dataDir, bindings: CONFIG });
  assert.equal(await none.press(request, renewed.id), 409);
  assert.deepEqual(await none.sql("SELECT status FROM requests"), [{ status: "pending" }]);
  assert.equal(await none.press(request), 200);
  assert.deepEqual(await none.sql("SELECT detail_json FROM events WHERE event = 'decided'"), [{ detail_json: '{"decision":"approved","via":"phone"}' }]);
});

test("a row that someone else added makes no phone active", async (t) => {
  const { setUp, list, create, press, sql } = start(t);
  const { setups: [real] } = await setUp();
  // Someone with the database, but not the secrets, aims the alerts at himself.
  await sql(`INSERT INTO phone_setups (number, id, endpoint, p256dh, auth, seal, created_at)
    SELECT number + 1, 'forged', 'https://fcm.googleapis.com/thief', p256dh, auth, seal, created_at FROM phone_setups`);
  assert.deepEqual((await list()).setups.map(({ active }) => active), [false, false]);
  const request = await create();
  for (const id of ["forged", real.id]) assert.equal(await press(request, id), 409);
  assert.equal((await setUp()).setups[0].active, true); // the owner can set up again
});

test("the setup stays when the test alert fails, and the answer says so", async (t) => {
  let answer = async () => new Response("private-address is not known", { status: 403 });
  const { setUp, pushes, logs } = start(t, { answer: () => answer() });
  const refused = await setUp();
  assert.equal(refused.alert, "fcm.googleapis.com refused the test alert (status 403). This phone is set up, but alerts do not reach it.");
  assert.equal(refused.setups[0].active, true);
  answer = async () => new Response(null, { status: 307, headers: { Location: "https://elsewhere.example/" } });
  assert.match((await setUp()).alert!, /refused the test alert \(status 307\)/);
  assert.ok(pushes.every(({ url }) => url === PUSH)); // the redirect was not followed
  answer = () => new Promise(() => {}); // never answers
  assert.equal((await setUp()).alert, "No answer from fcm.googleapis.com (TimeoutError). The test alert may still arrive.");
  assert.doesNotMatch(logs.join("\n"), /private-address|elsewhere/);
});

test("without OWNER_CREDENTIAL only the setup is closed", async (t) => {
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
  const types: Record<string, string> = { "/setup": "text/html; charset=utf-8", "/setup.webmanifest": "application/manifest+json",
    "/setup-icon-192.png": "image/png", "/setup-icon-512.png": "image/png" };
  for (const path of PAGES) {
    const { status, text, headers } = await call(path, { method: "GET", headers: {} });
    assert.equal(status, 200, path);
    assert.equal(headers.get("content-type"), types[path] ?? "text/javascript; charset=utf-8");
    if (types[path] !== "image/png") assert.doesNotMatch(text, /https?:|\/\/[a-z]|\/decide|innerHTML|caches|localStorage|indexedDB/i, path);
    assert.ok(!text.includes(OWNER_CREDENTIAL));
    assert.equal((await call(path, { method: "POST" })).status, 404, path);
  }
  assert.match((await call("/setup", { method: "GET" })).text, /your own Home screen icon or bookmark[^<]*never from a link/i);
  for (const [path, method] of [...PAGES.map((p) => [p, "GET"]), ...CALLS.map((p) => [p, "POST"])]) {
    const { headers } = await call(path, { method });
    assert.equal(headers.get("cache-control"), "no-store", path);
    assert.equal(headers.get("referrer-policy"), "no-referrer");
    assert.equal(headers.get("x-content-type-options"), "nosniff");
    assert.equal(headers.get("x-frame-options"), "DENY");
    assert.equal(headers.get("content-security-policy"),
      "default-src 'none'; script-src 'self'; worker-src 'self'; connect-src 'self'; manifest-src 'self'; img-src 'self'; style-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'");
  }
  for (const path of ["/setup/", "/setup/x", "/setup.js/", "/setup/save/", "/trial", "/trial.js", "/trial-worker.js", "/trial/send", "/trial/result"]) {
    assert.equal((await call(path)).status, 404, path);
    assert.equal((await call(path, { method: "GET" })).status, 404, path);
  }
});

test("Chrome can install the page: its manifest has a name, a start address, and real icons", async (t) => {
  const { mf, call } = start(t);
  const manifest = JSON.parse((await call("/setup.webmanifest", { method: "GET" })).text);
  assert.ok(manifest.name);
  assert.deepEqual([manifest.start_url, manifest.display], ["/setup", "standalone"]);
  assert.deepEqual(manifest.icons.map((icon: { sizes: string }) => icon.sizes), ["192x192", "512x512"]);
  for (const { src, sizes, type } of manifest.icons) {
    const png = Buffer.from(await (await mf.dispatchFetch(`${GATE}${src}`)).arrayBuffer());
    assert.equal(png.subarray(1, 4).toString(), "PNG");
    assert.deepEqual([`${png.readUInt32BE(16)}x${png.readUInt32BE(20)}`, "image/png"], [sizes, type]);
  }
});

test("an empty push shows that a phone was set up, and tells an open page", async (t) => {
  const { call } = start(t);
  const listeners: Record<string, (event: unknown) => void> = {};
  const shown: unknown[] = [];
  const told: unknown[] = [];
  const scope = {
    addEventListener: (name: string, run: (event: unknown) => void) => { listeners[name] = run; },
    skipWaiting: () => {},
    registration: { showNotification: async (...args: unknown[]) => { shown.push(args); } },
    clients: { matchAll: async () => [{ postMessage: (message: unknown) => told.push(message) }] },
  };
  runInNewContext((await call("/setup-worker.js", { method: "GET" })).text, { self: scope });
  const waits: Promise<unknown>[] = [];
  listeners.push({ data: null, waitUntil: (work: Promise<unknown>) => waits.push(work) });
  assert.equal(waits.length, 1);
  await waits[0];
  assert.equal(JSON.stringify(shown), JSON.stringify([["A phone was set up for your gate",
    { body: "If this was not you, stop the gate now. The setup guide says how. There is nothing to approve here." }]]));
  assert.deepEqual(told, ["alert arrived"]);

  // An alert that Android or Chrome did not let through has not arrived.
  scope.registration.showNotification = async () => { throw new TypeError("no permission"); };
  listeners.push({ waitUntil: (work: Promise<unknown>) => waits.push(work) });
  await assert.rejects(waits[1], /no permission/);
  assert.equal(told.length, 1);
  // Nothing happens on a tap: there is nothing to approve.
  listeners.notificationclick({ notification: { data: null }, waitUntil: () => assert.fail("the tap did something") });
});

// Runs the real page script against the real Worker, with a stand-in for the
// parts that only a phone has.
async function openPage(gate: ReturnType<typeof start>, { endpoint = PUSH, permission = "granted", worker = "current" as "none" | "current" | "old" | "offline", google = "answers" as "answers" | "refuses" | "is silent" } = {}) {
  const elements: Record<string, any> = Object.fromEntries(["secret", "set-up", "list", "host", "status", "alert", "setups", "channel", "worker"].map((id) => [id, { value: "", textContent: "" }]));
  const shown = { setups: [] as string[] };
  elements.setups.replaceChildren = (...items: { textContent: string }[]) => { shown.setups = items.map((item) => item.textContent); };
  const steps: string[] = [];
  const sent: { path: string; init: any }[] = [];
  const phone = { offline: false, applicationServerKey: undefined as unknown };
  const registration = { scope: `${GATE}/`, unregister: async () => { steps.push("own worker removed"); }, pushManager: {
    getSubscription: async () => ({ unsubscribe: async () => { steps.push("old one removed"); } }),
    subscribe: async (options: { userVisibleOnly: boolean; applicationServerKey: unknown }) => {
      if (google === "is silent") return new Promise(() => {});
      if (google === "refuses") throw new Error("Registration failed - push service not available");
      steps.push("subscribed");
      assert.equal(options.userVisibleOnly, true);
      phone.applicationServerKey = options.applicationServerKey;
      const { keys } = subscription();
      return { endpoint, toJSON: () => ({ endpoint, expirationTime: null, keys }) };
    },
  } };
  const installing: any = { state: "installing" };
  const serviceWorker: any = {
    getRegistration: async (scope: string) => {
      assert.equal(scope, "/");
      return worker === "none" ? undefined : { active: { state: "activated" }, installing: worker === "old" ? installing : null,
        update: async () => { if (worker === "offline") throw new TypeError("offline"); } };
    },
    register: async (_: string, { scope }: { scope: string }) => { assert.equal(scope, "/"); return registration; },
    ready: Promise.resolve(registration),
    getRegistrations: async () => [registration, { scope: `${GATE}/trial`, unregister: async () => { steps.push("trial removed"); } }],
  };
  runInNewContext((await gate.call("/setup.js", { method: "GET" })).text, {
    document: { getElementById: (id: string) => elements[id], createElement: () => ({ textContent: "" }) },
    Notification: { requestPermission: async () => permission },
    navigator: { serviceWorker },
    location: { origin: GATE },
    fetch: async (path: string, init: any) => {
      if (phone.offline) return new Promise(() => {});
      sent.push({ path, init });
      return gate.mf.dispatchFetch(`${GATE}${path}`, { method: init.method, headers: init.headers, body: init.body });
    },
    setTimeout: (run: () => void, ms: number) => setTimeout(run, ms / 30),
    clearTimeout, URL,
  });
  const tap = (id: string, secret = OWNER_CREDENTIAL) => {
    elements.secret.value = secret;
    return elements[id].onclick() as Promise<void>;
  };
  await pause(0); // the check of the alert script has started
  return { elements, shown, steps, sent, phone, tap, activate: () => { installing.state = "activated"; installing.onstatechange(); }, arrive: () => serviceWorker.onmessage({ data: "alert arrived" }) };
}

test("the page sets up the phone, lists every setup, and says when it replaced one", async (t) => {
  const gate = start(t);
  const { elements, shown, steps, sent, phone, tap, arrive } = await openPage(gate);
  await tap("set-up", ` ${OWNER_CREDENTIAL}\n`); // as pasted
  assert.deepEqual(steps, ["trial removed", "old one removed", "subscribed"]);
  assert.equal(phone.applicationServerKey, (await gate.list()).publicKey);
  assert.equal(elements.host.textContent, "Push host: fcm.googleapis.com");
  assert.match(elements.status.textContent, /^This phone is set up\. No phone was active before\.$/);
  assert.match(elements.alert.textContent, /accepted the test alert \(status 201\)/);
  assert.equal(elements.secret.value, ""); // not left on the screen
  assert.equal(shown.setups.length, 1);
  assert.match(shown.setups[0], /^ACTIVE: .*\d/);
  arrive();
  assert.equal(elements.alert.textContent, "The test alert arrived on this phone.");

  // Only what Chrome gave the page was sent, and the secret only in the header.
  const { endpoint, keys, ...rest } = JSON.parse(sent.find(({ path }) => path === "/setup/save")!.init.body);
  assert.deepEqual([endpoint, Object.keys(keys).sort(), rest], [PUSH, ["auth", "p256dh"], {}]);
  for (const { path, init } of sent) {
    assert.ok(!(path + (init.body ?? "")).includes(OWNER_CREDENTIAL));
    assert.equal(init.headers.Authorization, `Bearer ${OWNER_CREDENTIAL}`);
  }

  const second = await openPage(gate);
  await second.tap("set-up");
  assert.match(second.elements.status.textContent, /^This phone is set up\. It replaced the setup of .*\d.*If you did not make that one/);
  const third = await openPage(gate);
  await third.tap("list"); // changes nothing
  assert.deepEqual(third.steps, []);
  assert.equal(third.shown.setups.length, 2);
  assert.deepEqual(third.shown.setups.map((text) => /^(ACTIVE|not active): /.exec(text)?.[1]), ["ACTIVE", "not active"]);
  third.arrive(); // an alert it did not ask for is not called its test
  assert.equal(third.elements.alert.textContent, "");
});

test("the page says which way requests come, and whether an earlier phone has the new alert script", async (t) => {
  const chrome = await openPage(start(t, { bindings: { ...CONFIG, OWNER_CREDENTIAL, ALERTS: "chrome" } }), { worker: "old" });
  assert.match(chrome.elements.worker.textContent, /^Checking/);
  chrome.activate();
  assert.match(chrome.elements.worker.textContent, /is up to date/);
  assert.deepEqual(chrome.steps, []); // no new setup
  await chrome.tap("list");
  assert.match(chrome.elements.channel.textContent, /^Through Chrome/);

  const gate = start(t);
  const ntfy = await openPage(gate);
  assert.match(ntfy.elements.worker.textContent, /is up to date/);
  await ntfy.tap("list");
  assert.match(ntfy.elements.channel.textContent, /^Through ntfy/);
  assert.match((await openPage(gate, { worker: "offline" })).elements.worker.textContent, /^Could not check/);
  assert.equal((await openPage(gate, { worker: "none" })).elements.worker.textContent, "");
});

test("the page explains when Chrome cannot reach Google, or it cannot reach the gate", { timeout: 20_000 }, async (t) => {
  const gate = start(t);
  for (const [google, reason] of [["is silent", "no answer within 30 seconds"], ["refuses", "Registration failed - push service not available"]] as const) {
    const { elements, tap, sent } = await openPage(gate, { google });
    await tap("set-up");
    assert.equal(elements.status.textContent, `Chrome could not register this phone with Google (${reason}). Check the connection and try again. This phone may get no alerts until a setup succeeds.`);
    assert.deepEqual(sent.map(({ path }) => path), ["/setup/list"]);
    assert.equal(elements["set-up"].disabled, false);
  }
  assert.deepEqual((await gate.list()).setups, []);

  const offline = await openPage(gate);
  offline.phone.offline = true;
  await offline.tap("list");
  assert.match(offline.elements.status.textContent, /^The gate did not answer within 30 seconds\./);
});

test("the page shows a refusal, whoever refused", async (t) => {
  const gate = start(t);
  const blocked = await openPage(gate, { endpoint: "https://push.evil.example/private-address" });
  await blocked.tap("set-up");
  assert.equal(blocked.elements.host.textContent, "Push host: push.evil.example");
  assert.match(blocked.elements.status.textContent, /does not send to this push host.*400/);
  assert.doesNotMatch(JSON.stringify(blocked.elements), /private-address/);

  const { elements, tap, steps } = await openPage(gate);
  await tap("set-up", "wrong");
  assert.match(elements.status.textContent, /missing or wrong credential.*401/);
  assert.deepEqual(steps, []); // a wrong secret must not cost the phone its subscription
  assert.equal(elements["set-up"].disabled, false);

  const denied = await openPage(gate, { permission: "denied" });
  await denied.tap("set-up");
  assert.match(denied.elements.status.textContent, /not allowed/i);
  assert.equal(denied.sent.length, 0);
});

test("the page names a problem with the secret's characters, and sends nothing", { timeout: 20_000 }, async (t) => {
  const gate = start(t);
  for (const secret of ["", "two words", "caf\u00e9", "\u201cquoted\u201d", "a\u200bb"]) {
    for (const button of ["set-up", "list"]) {
      const { elements, steps, sent, tap } = await openPage(gate);
      await Promise.race([tap(button, secret), pause(500)]); // it must not try again forever
      assert.match(elements.status.textContent, /^The secret is empty, or has a character/, JSON.stringify([button, secret]));
      assert.deepEqual([steps, sent], [[], []]);
      assert.equal(elements[button].disabled, false);
    }
  }
});
