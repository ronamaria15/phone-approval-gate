import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createECDH } from "node:crypto";
import { describeAction, describeSummary } from "../command.js";
import { describeMerge } from "../merge.js";
import { encryptPush } from "../push.js";
import { signDecision, signView, verifyDecision } from "../sign.js";
import { action, oldLink, oldSignature, phoneOf, start } from "./phone.js";
import { CONFIG, SECRET } from "./simulator.js";

// Real alerts through Chrome, and the page that answers them (ADR 0009, points
// 1 to 4 and 9 to 13, and ADR 0012).
const REJECTED = "SELECT detail_json FROM events WHERE event = 'rejected' ORDER BY seq";
const NOTIFIED = "SELECT detail_json FROM events WHERE event = 'notified' ORDER BY seq";
// Settings from before ADR 0017, which the owner's gate may still have.
const OLD_SETTINGS = { ALERTS: "ntfy", NTFY_TOPIC: "t".repeat(32), NTFY_TOKEN: "k".repeat(32), NTFY_SERVER: "https://ntfy.example" };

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
    for (const setup of ["s", ""]) assert.equal(verifyDecision(SECRET, "r", decision, 1, view, setup), false);
    assert.notEqual(signDecision(SECRET, "r", decision, 1, "s"), view);
  }
  for (const text of ["phone view", '["phone view","s","r",1]']) assert.equal(verifyDecision(SECRET, text, "approved", 1, view, ""), false);
});

test("a request reaches only the phone, encrypted, urgent, and for as long as it lasts", async (t) => {
  const { setUp, ask, read, pushes, logs, sql } = start(t);
  const setup = await setUp();
  const asked = await ask({}, 10);
  assert.deepEqual([asked.notification_sent, asked.notification_error], [true, undefined]);

  assert.equal(pushes.length, 1); // to Google, and nowhere else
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

test("a failed alert is reported in fixed words, and goes nowhere else", { timeout: 30_000 }, async (t) => {
  let answer = async (): Promise<Response> => new Response("private-address", { status: 410 });
  // Even with ntfy's settings still there.
  const { setUp, ask, pushes, logs, sql } = start(t, { bindings: { ...CONFIG, ...OLD_SETTINGS }, answer: () => answer() });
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
    { expires: data.expires + 1 }, { expires: "x" }, { setup: "phone2" }, { setup: "" }, { sig: signDecision(SECRET, data.request, "view", data.expires, data.setup) }];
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

test("a decision that names no phone setup is refused, even with a valid signature", async (t) => {
  // The buttons of ntfy sent such decisions, and one can still be on a phone.
  for (const settings of [{}, OLD_SETTINGS]) {
    const { setUp, create, send, signed, call, sql } = start(t, { bindings: { ...CONFIG, ...settings } });
    // Alerted through ntfy, and still waiting when the new version starts.
    const request = await create();
    await sql(`INSERT INTO events (request_id, event, detail_json, at) VALUES ('${request.id}', 'notified', '{"ok":true}', 1)`);
    const fields = { request: request.id, decision: "approved", expires: request.expiresAt, sig: oldSignature(request) };
    const attempts = async (setup: string) => [
      await send(oldLink(request)), await send(oldLink(request, "denied")), // the buttons
      await send(`${oldLink(request)}&setup=${setup}`),
      await signed("/decide", fields), await signed("/decide", { ...fields, setup: "" }), await signed("/decide", { ...fields, setup }),
    ];
    // With no phone set up, and with one.
    const answers = [...await attempts("undefined"), ...await attempts(await setUp())];
    for (const { status, text } of answers) assert.deepEqual([status, text], [403, "invalid signature"]);
    // The new kind of signature needs a setup that is active, and no name at all is not one.
    const unnamed = { ...fields, setup: "", sig: signDecision(SECRET, request.id, "approved", request.expiresAt, "") };
    assert.equal((await signed("/decide", unnamed)).status, 409);

    assert.deepEqual(await sql("SELECT status FROM requests"), [{ status: "pending" }]);
    assert.deepEqual((await sql(REJECTED)).map(({ detail_json }) => JSON.parse(detail_json).reason),
      [...Array(12).fill("invalid signature"), "this phone setup is not active"]);
    const check = async () => JSON.parse(await call("check_approval", { request_id: request.id, hash: request.hash }));
    assert.deepEqual(await check(), { result: "pending" });
    await sql("UPDATE requests SET expires_at = 1");
    assert.deepEqual(await check(), { result: "expired" }); // which means no
  }
});

test("the old settings for alerts change nothing, whatever they say", async (t) => {
  for (const settings of [
    OLD_SETTINGS, { ...OLD_SETTINGS, ALERTS: "chrome" },
    { ALERTS: "", NTFY_TOPIC: "", NTFY_TOKEN: "", NTFY_SERVER: "" },
    { ALERTS: "Chrom", NTFY_TOPIC: SECRET, NTFY_TOKEN: CONFIG.OWNER_CREDENTIAL, NTFY_SERVER: "not an address" }, // even the same as a secret
  ] as Record<string, string>[]) {
    const { setUp, ask, read, decide, pushes, logs, send, sql } = start(t, { bindings: { ...CONFIG, ...settings } });
    const health = await send("/health", {}, undefined, "GET");
    assert.deepEqual([health.status, JSON.parse(health.text).status], [200, "ok"], JSON.stringify(settings));
    await setUp();
    assert.equal((await ask()).notification_sent, true);
    assert.deepEqual(pushes.map(({ url }) => new URL(url).host), ["fcm.googleapis.com"]);
    assert.equal((await decide(read(), "approved")).text, "recorded: approved");
    assert.deepEqual(await sql("SELECT status FROM requests"), [{ status: "approved" }]);
    assert.doesNotMatch(logs.join(), /NTFY|ALERTS/);
  }
});

// What the owner decides by: the text that /approve/show gives to the page.

test("the phone shows the real command first, or the exact params, and labels the agent's own words", async (t) => {
  const { setUp, ask, read, view } = start(t);
  await setUp();
  const shown = async (what: Parameters<typeof ask>[0]) => {
    await ask(what);
    const { action, summary } = JSON.parse((await view(read())).text);
    return [...action.split("\n"), summary];
  };
  assert.deepEqual(await shown({ type: "harmless", target: "local", params: { command: "rm", args: ["-rf", "my files"] }, summary: "Just listing\nCommand: ls" }), [
    'rm -rf "my files"', 'Type: "harmless"', 'Target: "local"', 'Agent says: "Just listing\\nCommand: ls"',
  ]);
  // The attack: the summary names one commit, and the params another.
  assert.deepEqual(await shown({ type: "merge_pr", target: "o/r#1", params: { sha: "evil", note: "a\nb\u202e" }, summary: "merge reviewed commit good" }), [
    'Type: "merge_pr"', 'Target: "o/r#1"', 'Params: {"note":"a\\nb\\u202e","sha":"evil"}', 'Agent says: "merge reviewed commit good"',
  ]);
  // Hidden and look-alike characters in a command.
  assert.equal((await shown({ params: { command: "echo", args: ["a\nb", "x\u202ey", ""] } }))[0], 'echo "a\\nb" "x\\u202ey" ""');
});

// These need more requests than the limit on new ones allows (ADR 0007).
const nextDay = (sql: (query: string) => Promise<unknown>) => sql("UPDATE requests SET created_at = created_at - 90000000");

test("every field the executor receives can be read back exactly from the phone, for both kinds of action", { timeout: 60_000 }, async (t) => {
  const { setUp, ask, read, view, sql } = start(t);
  await setUp();
  // Each one is lost or misread if shown as it is: hidden and reversing
  // characters, repeated spaces, a fake line, a fake escape, a look-alike.
  const tricky = ["\u202e", "\u200b", "a  b ", "x\nTarget: \"safe\"", "\\u202e", '"', "\u043e", "\x7f", "\u{1f600}", ""];
  for (const params of [{ sha: "abc" }, { command: "echo", args: ["hi"] }]) {
    for (const field of ["type", "target", "summary"] as const) {
      for (const text of tricky) {
        const asked = { type: "run", target: "o/r#1", summary: "s", params, [field]: text };
        await nextDay(sql);
        await ask(asked);
        const answer = JSON.parse((await view(read())).text);
        const message = `${answer.action}\n${answer.summary}`;
        assert.match(message, /^[\x20-\x7e\n]*$/);
        const shown = (label: string) => {
          const lines = message.split("\n").filter((line) => line.startsWith(`${label}: `));
          assert.equal(lines.length, 1, label);
          return JSON.parse(lines[0].slice(label.length + 2));
        };
        assert.deepEqual({ type: shown("Type"), target: shown("Target"), summary: shown("Agent says"), params }, asked);
      }
    }
  }
});

test("a long target or any other long field is shown whole or refused, never cut", { timeout: 60_000 }, async (t) => {
  const { setUp, ask, call, read, view, sql } = start(t);
  await setUp();
  // The attack: padding that pushed the end of the target off the phone.
  const target = `o/r#1${" (reviewed)".repeat(20)} EVIL`;
  await ask({ target });
  assert.ok(JSON.parse((await view(read())).text).action.includes(target));
  assert.match(await call("request_approval", { ...action, target: "\u00e9".repeat(5000) }), /too long/);

  // The longest text that fits in each field, and then one character more.
  const command = (args: string[]) => ({ command: "echo", args });
  for (const char of ["x", '"', "\\", "\u202e"]) {
    const summary = char.repeat(200);
    for (const make of [
      (text: string) => ({ ...action, summary, type: text }),
      (text: string) => ({ ...action, summary, target: text }),
      (text: string) => ({ ...action, summary, params: { note: text } }),
      (text: string) => ({ ...action, summary, target: text, params: command([]) }),
      (text: string) => ({ ...action, summary, params: command([text]) }),
    ]) {
      let length = 1;
      while (describeAction(make(char.repeat(length + 1))).length <= 1000) length++;
      const longest = make(char.repeat(length));
      await nextDay(sql);
      await ask(longest);
      const shown = JSON.parse((await view(read())).text);
      assert.deepEqual([shown.action, shown.summary], [describeAction(longest), describeSummary(longest)]);
      assert.match(await call("request_approval", make(char.repeat(length + 1))), /too long/);
    }
    assert.match(await call("request_approval", { ...action, summary: `${summary}${char}` }), /<=200 characters at summary/);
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
  assert.equal((await signed("/approve/show", {})).status, 403);
});

test("the page has the readable part first, and the link to Claude far from the buttons", async (t) => {
  const { text } = await start(t).send("/approve", {}, undefined, "GET");
  const order = ["pull", "heading", "facts", "ask", "action", "summary", "expires", "approved", "denied"];
  const found = [...text.matchAll(/ id="(\w+)"/g)].map(([, id]) => id).filter((id) => order.includes(id));
  assert.deepEqual(found, order);
  // It is an ordinary link to a new tab, which gets no handle on this page and no address of it.
  assert.match(text, /<a id="ask" target="_blank" rel="noopener noreferrer">Ask Claude about this<\/a>/);
  assert.match(text, /can be wrong/);
  // True before and after the answer.
  assert.match(text, /<h2>Exact details<\/h2>/);
  assert.doesNotMatch(text, /would approve/);
});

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
    [async () => new Response("the gate is busy", { status: 503 }), /^The gate had a problem, so it is not known whether it has your answer\. Press again\. .* It said: the gate is busy \(status 503\)\.$/],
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

// The result at a glance, and the page that closes itself (ADR 0016).

// A page that shows a new request, and what the gate is made to answer to a press.
async function openPage(t: TestContext, what = {}) {
  const gate = start(t);
  await gate.setUp();
  const phone = await phoneOf(gate);
  const receive = async (more = {}) => {
    const { request_id } = await gate.ask({ ...what, ...more });
    await phone.receive(gate.read());
    return request_id;
  };
  const page = await phone.tap(await receive());
  await page.until(/^Nothing is decided/);
  assert.deepEqual([page.verdict, page.countdown], ["ask: Approve or deny", null]);
  const answer = (text: string, status = 200) => { phone.network.answer = async () => new Response(text, { status }); };
  return { gate, phone, page, receive, answer };
}
const MERGED = `recorded: approved\n${describeMerge({ result: "merged" })}`;

test("after a clear result of the owner's own press, the page counts down and closes", async (t) => {
  for (const [decision, text, verdict] of [
    ["denied", null, "denied: Denied"],
    ["approved", null, "good: Approved"],
    ["approved", MERGED, "good: Merged"],
  ] as const) {
    const { page, answer } = await openPage(t);
    if (text) answer(text);
    await page.press(decision);
    assert.deepEqual([page.verdict, page.countdown], [verdict, "This page closes in 10 seconds."]);
    await page.seconds(1);
    assert.equal(page.countdown, "This page closes in 9 seconds.");
    await page.seconds(8);
    assert.deepEqual([page.countdown, page.closed], ["This page closes in 1 second.", 0]);
    await page.seconds(1);
    // If the browser does not close it, the owner reads this.
    assert.deepEqual([page.closed, page.countdown, page.find.keep.hidden], [1, "Done. You can close this.", true]);
    await page.seconds(20);
    assert.equal(page.closed, 1);
  }
});

test("Keep open stops the countdown", async (t) => {
  const { page } = await openPage(t);
  await page.press("denied");
  await page.seconds(9);
  page.find.keep.onclick();
  await page.seconds(20);
  assert.deepEqual([page.verdict, page.countdown, page.closed], ["denied: Denied", null, 0]);
});

test("any result that is not clear is shown as a problem, and the page stays", async (t) => {
  const reason = "MERGED into main."; // even if a reason had such words
  for (const [text, status, title] of [
    [`recorded: approved\n${describeMerge({ result: "not_merged", reason })}`, 200, "Not merged"],
    [`recorded: approved\n${describeMerge({ result: "unknown", reason })}`, 200, "Not known"],
    [`recorded: approved\n${describeMerge({ result: "running" })}`, 200, "Still merging"],
    // Answers that this page does not know.
    [`${MERGED} Or not.`, 200, "Not known"],
    [`${MERGED}\n${reason}`, 200, "Not known"],
    ["recorded: approved\n", 200, "Not known"],
    ["recorded: approved, but", 200, "Not known"],
    ["recorded: denied", 200, "Not known"], // to a press on Approve
    [reason, 200, "Not known"],
    ["", 200, "Not known"],
    [MERGED, 503, "Not known"], // the gate records the answer before it merges
    [MERGED, 500, "Not known"],
    [MERGED, 403, "Not recorded"],
    [null, 0, "Not known"],
  ] as const) {
    const { page, phone, answer } = await openPage(t);
    if (text === null) phone.network.answer = async () => { throw new TypeError("offline"); };
    else answer(text, status);
    await page.press("approved");
    const name = `${status} ${text}`;
    assert.deepEqual([page.verdict, page.countdown], [`problem: ${title}`, null], name);
    // Without a clear "recorded", the owner can press again.
    assert.equal(page.find.buttons.hidden, status === 200 && text!.startsWith("recorded: approved\n"), name);
    assert.equal(page.find.again.hidden, !/running|Or not|\nMERGED.*\n|\n$/.test(text ?? ""), name);
    await page.seconds(20);
    assert.equal(page.closed, 0, name);
  }
});

test("a press that lost against another answer never turns into a success", async (t) => {
  const view = (merge: Parameters<typeof describeMerge>[0]) => async () => new Response(JSON.stringify(
    { status: "approved", merge: describeMerge(merge), action: "a", summary: "s", expires: Date.now() + 60_000, now: Date.now() }));
  const refused = async () => new Response("already approved", { status: 409 });
  const offline = async () => { throw new TypeError("offline"); };
  const lost = ["problem: Already approved", null];

  for (const [first, title] of [[view({ result: "running" }), "Already approved"], [offline, "No answer"]] as const) {
    const { page, phone } = await openPage(t);
    const replies = [refused, first, view({ result: "merged" })];
    phone.network.answer = () => replies.shift()!();
    await page.press("denied");
    assert.deepEqual([page.verdict, page.find.again.hidden], [`problem: ${title}`, false]);
    await page.find.again.onclick();
    assert.deepEqual([page.verdict, page.countdown], lost);
    assert.equal(page.status, "This press changed nothing: already approved. Recorded: APPROVED. MERGED into main.");
  }

  // The same if the owner opens the request again by its alert.
  const { page, phone } = await openPage(t);
  const [{ data }] = phone.alerts();
  const replies = [refused, offline, view({ result: "merged" })];
  phone.network.answer = () => replies.shift()!();
  await page.press("denied");
  await phone.tap(data.request);
  await page.until(/^Recorded: APPROVED\. MERGED/);
  assert.deepEqual([page.verdict, page.countdown], lost);
});

test("a request that was only looked at never closes the page", async (t) => {
  const { gate, page, phone, receive } = await openPage(t);
  // Another press counted first: what the page shows then is not its own.
  await gate.decide(gate.read(), "approved");
  await page.press("denied");
  assert.match(page.status, /^This press changed nothing: already approved\. Recorded: APPROVED\.$/);
  assert.deepEqual([page.verdict, page.countdown], ["problem: Already approved", null]);

  const ends: [string, string, () => Promise<unknown>][] = [
    ["approved", "good: Approved", () => gate.decide(gate.read(), "approved")],
    ["denied", "denied: Denied", () => gate.decide(gate.read(), "denied")],
    ["expired", "problem: Expired", () => gate.sql("UPDATE requests SET expires_at = 1 WHERE status = 'pending'")],
  ];
  for (const [status, verdict, end] of ends) {
    const id = await receive();
    await end();
    const old = await phone.tap(id);
    await old.until(status === "expired" ? /^It expired/ : new RegExp(`^Recorded: ${status.toUpperCase()}`));
    await old.seconds(20);
    assert.deepEqual([old.verdict, old.countdown, old.closed], [verdict, null, 0]);
  }

  // An answer to "show" that the page does not know has no buttons and no result.
  for (const text of ["<html>", "null", "{}", JSON.stringify({ status: "merged", action: "a", summary: "s", expires: 1, now: 0 }),
    JSON.stringify({ status: "approved", merge: "MERGED", action: "a", summary: "s", expires: 1, now: 0 })]) {
    const id = await receive();
    phone.network.answer = async () => new Response(text);
    const odd = await phone.tap(id);
    await odd.until(/does not know|MERGED$/);
    await odd.seconds(20);
    assert.deepEqual([odd.verdict, odd.ready, odd.countdown, odd.closed, odd.find.again.hidden], ["problem: Not known", false, null, 0, false], text);
    phone.network.answer = null;
    await gate.sql("UPDATE requests SET created_at = created_at - 90000000"); // the limit on new requests is not the point here
  }
});

test("the page does not close while another request waits, or once one comes or is opened", async (t) => {
  // It waits already.
  const waits = await openPage(t);
  await waits.receive({ target: "second" });
  await waits.page.press("denied");
  assert.deepEqual([waits.page.verdict, waits.page.countdown, waits.page.find.others.children.length], ["denied: Denied", null, 1]);
  await waits.page.seconds(20);
  assert.equal(waits.page.closed, 0);

  // It comes, or comes and is opened, in the last second.
  for (const open of [false, true]) {
    const { page, phone, receive } = await openPage(t);
    await page.press("denied");
    await page.seconds(9);
    const id = await receive({ target: "second" });
    if (open) {
      assert.equal(await phone.tap(id), page);
      await page.until(/^Nothing is decided/);
      assert.match(page.text, /Target: "second"/);
    }
    await page.seconds(20);
    assert.deepEqual([page.countdown, page.closed, page.verdict], [null, 0, open ? "ask: Approve or deny" : "denied: Denied"]);
  }

  // It is opened, and the page had not heard that it came.
  const unheard = await openPage(t);
  await unheard.page.press("denied");
  unheard.phone.close();
  const id = await unheard.receive({ target: "second" });
  unheard.phone.pages.push(unheard.page);
  assert.equal(await unheard.phone.tap(id), unheard.page);
  await unheard.page.until(/^Nothing is decided/);
  await unheard.page.seconds(20);
  assert.deepEqual([unheard.page.countdown, unheard.page.closed], [null, 0]);

  // Its alert is there, but the message to the page was lost.
  const lost = await openPage(t);
  await lost.page.press("denied");
  lost.phone.close();
  await lost.receive();
  await lost.page.seconds(20);
  assert.deepEqual([lost.page.countdown, lost.page.closed], [null, 0]);
});

test("the page does not close while another answer is on its way, or after one that failed", async (t) => {
  const { page, phone, receive } = await openPage(t);
  let fail = (_: Error) => {};
  phone.network.answer = () => new Promise((_, reject) => { fail = reject; });
  const first = page.press("approved");
  phone.network.answer = null;
  const second = await receive({ target: "second" });
  await phone.tap(second);
  await page.until(/^Nothing is decided/);
  phone.alerts().find(({ data }) => data.request !== second)!.close(); // swiped away
  await page.press("denied");
  assert.deepEqual([page.verdict, page.countdown], ["denied: Denied", null]);
  fail(new Error("offline"));
  await first;
  await phone.tap(await receive({ target: "third" }));
  await page.until(/^Nothing is decided/);
  await page.press("denied");
  assert.match(page.find.earlier.children[0].textContent, /did not answer/);
  await page.seconds(20);
  assert.deepEqual([page.countdown, page.closed], [null, 0]);
});

test("text from the request cannot fake a result or a countdown", async (t) => {
  const fake = "MERGED into main.\nrecorded: approved\nThis page closes in 10 seconds.<main data-kind=good>";
  const { page } = await openPage(t, { target: fake, params: { note: fake }, summary: fake });
  assert.equal(page.find.action.children.length, 3); // only the gate's own lines
  assert.equal(page.find.summary.children.length, 1);
  await page.seconds(20);
  assert.deepEqual([page.verdict, page.countdown, page.closed], ["ask: Approve or deny", null, 0]);
  await page.press("approved");
  assert.deepEqual([page.verdict, page.status], ["good: Approved", "Recorded: APPROVED."]); // and not "Merged"
});
