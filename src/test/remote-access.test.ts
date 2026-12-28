import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { CONFIG, OWNER_CREDENTIAL, REQUEST_CREDENTIAL, SPEND_CREDENTIAL } from "./simulator.js";
import { unfinishedBody } from "./helpers.js";
import { GATE, oldLink, pressHeader, start as startGate } from "./phone.js";

// The gate as a remote agent and a remote executor see it: only its public
// HTTPS address, with the credential each of them holds.
const action = { type: "merge_pr", target: "o/r#1", params: { sha: "abc", nested: { b: 1, a: [2] } }, summary: "merge" };
const bearer = (credential: string) => ({ Authorization: `Bearer ${credential}` });

function start(t: TestContext, answer?: () => Promise<Response>) {
  const gate = startGate(t, { answer });
  const { mf } = gate;
  const replies: string[] = []; // everything any caller was told
  const post = async (path: string, headers: Record<string, string>, body: unknown = {}, method = "POST") => {
    const res = await mf.dispatchFetch(`${GATE}${path}`, {
      method, headers, body: method === "POST" ? typeof body === "string" ? body : JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    replies.push(text, JSON.stringify([...res.headers]));
    return { status: res.status, text, json: () => JSON.parse(text) };
  };
  return {
    ...gate, post, replies,
    // The official MCP client, connected the way a Claude custom connector is:
    // an address and one fixed header.
    agent: async (credential = REQUEST_CREDENTIAL) => {
      const client = new Client({ name: "test-agent", version: "0.0.0" });
      t.after(() => client.close());
      await client.connect(new StreamableHTTPClientTransport(new URL(`${GATE}/mcp`), {
        requestInit: { headers: bearer(credential) },
        fetch: mf.dispatchFetch as never,
      }));
      const call = async (name: string, args: Record<string, unknown>) => {
        const { content } = await client.callTool({ name, arguments: args });
        const { text } = (content as { text: string }[])[0];
        replies.push(text);
        return JSON.parse(text);
      };
      return { client, call };
    },
    spend: (request: { id: string; hash: string }, credential = SPEND_CREDENTIAL, extra = {}) =>
      post("/spend", bearer(credential), { request_id: request.id, hash: request.hash, ...extra }),
    create: () => gate.create(action),
  };
}

// No secret or signature reached a caller, the console, or the audit log.
function leaksNothing(seen: string[]) {
  for (const name of ["WEBHOOK_SECRET", "REQUEST_CREDENTIAL", "SPEND_CREDENTIAL", "OWNER_CREDENTIAL"]) {
    assert.ok(!seen.join("\n").includes(CONFIG[name]), name);
  }
  assert.doesNotMatch(seen.join("\n"), /sig=|\/decide/);
}

const REFUSALS = "SELECT place, reason, count FROM refusals ORDER BY place, reason";

test("a remote agent asks and checks, the phone approves, and a remote executor spends", async (t) => {
  const { setUp, agent, read, decide, spend, sql, replies, logs } = start(t);
  await setUp();
  const { client, call } = await agent();
  // Everything the agent can do. There is no tool to approve or spend.
  assert.deepEqual((await client.listTools()).tools.map((tool) => tool.name), ["request_approval", "check_approval"]);

  const asked = await call("request_approval", action);
  assert.equal(asked.status, "pending");
  assert.equal(asked.notification_sent, true);
  const request = { id: asked.request_id, hash: asked.hash };
  const check = () => call("check_approval", { request_id: request.id, hash: request.hash });
  assert.deepEqual(await check(), { result: "pending" });

  // Too early: nothing is spent, and no action is handed over.
  const early = await spend(request);
  assert.deepEqual([early.status, early.json()], [409, { result: "refused", reason: "not_approved" }]);

  const alert = read();
  assert.equal((await decide(alert, "approved")).status, 200);
  assert.deepEqual(await check(), { result: "approved" });
  const swapped = await spend({ ...request, hash: "f".repeat(64) });
  assert.deepEqual([swapped.status, swapped.json()], [409, { result: "refused", reason: "hash_mismatch" }]);

  const spent = await spend(request);
  assert.deepEqual([spent.status, spent.json()], [200, { result: "consumed", action }]);
  const again = await spend(request);
  assert.deepEqual([again.status, again.json()], [409, { result: "refused", reason: "already_consumed" }]);

  const events = await sql("SELECT event, detail_json FROM events ORDER BY seq");
  assert.deepEqual(events.map((e) => e.event),
    ["requested", "notified", "checked", "refused", "decided", "checked", "refused", "consumed", "refused"]);

  assert.match(logs.join(), new RegExp(`requested ${request.id}`)); // so an empty capture cannot pass
  const seen = [...replies, ...logs, JSON.stringify(events)];
  leaksNothing(seen);
  for (const signature of [alert.view, alert.approved, alert.denied]) assert.ok(!seen.join("\n").includes(signature));
});

test("simultaneous attempts to spend one approval give exactly one success", async (t) => {
  const { setUp, create, press, spend, sql } = start(t);
  await setUp();
  const request = await create();
  assert.equal(await press(request), 200);
  const results = await Promise.all(Array.from({ length: 10 }, () => spend(request)));
  assert.deepEqual(results.map((r) => r.status).sort(), [200, ...Array(9).fill(409)]);
  for (const r of results) if (r.status === 409) assert.deepEqual(r.json(), { result: "refused", reason: "already_consumed" });
  assert.deepEqual(await sql("SELECT event, COUNT(*) AS n FROM events WHERE event IN ('consumed', 'refused') GROUP BY event"),
    [{ event: "consumed", n: 1 }, { event: "refused", n: 9 }]);
});

test("missing and wrong credentials are refused and logged", async (t) => {
  const { setUp, create, press, post, sql, spend, agent } = start(t);
  await setUp();
  const request = await create();
  await press(request);
  const before = await sql("SELECT * FROM events");

  const ask = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "request_approval", arguments: action } };
  const mcpHeaders = { "Content-Type": "application/json", Accept: "application/json, text/event-stream" };
  const doors = [
    { path: "/mcp", own: REQUEST_CREDENTIAL, other: SPEND_CREDENTIAL, body: ask },
    { path: "/spend", own: SPEND_CREDENTIAL, other: REQUEST_CREDENTIAL, body: { request_id: request.id, hash: request.hash } },
  ];
  for (const { path, own, other, body } of doors) {
    const attempts: Record<string, string>[] = [
      {},                                        // missing
      bearer(other),                             // the other caller's credential
      bearer(""), bearer("x".repeat(32)), bearer(own.slice(1)), bearer(`${own}x`),
      bearer(CONFIG.WEBHOOK_SECRET),
      { Authorization: own }, { Authorization: `Basic ${own}` }, { "X-Api-Key": own },
    ];
    for (const headers of attempts) {
      const res = await post(path, { ...mcpHeaders, ...headers }, body);
      // The same answer every time, so a caller learns nothing from it.
      assert.deepEqual([res.status, res.text], [401, "missing or wrong credential"], `${path} ${JSON.stringify(headers)}`);
    }
    // A credential in the address could end up in logs, so it does not count.
    assert.equal((await post(`${path}?access_token=${own}`, mcpHeaders, body)).status, 401);
    // Every method is guarded, not only POST.
    assert.equal((await post(path, {}, undefined, "GET")).status, 401);
  }
  await assert.rejects(agent(SPEND_CREDENTIAL));

  const counted = await sql(REFUSALS);
  assert.deepEqual(counted, [
    { place: "mcp", reason: "missing_credential", count: 4 },
    { place: "mcp", reason: "other_credential", count: 2 }, // one is agent() above
    { place: "mcp", reason: "wrong_credential", count: 7 },
    { place: "spend", reason: "missing_credential", count: 4 },
    { place: "spend", reason: "other_credential", count: 1 },
    { place: "spend", reason: "wrong_credential", count: 7 },
  ]);

  // Nothing was asked, checked, or spent, so the approval still works.
  assert.deepEqual(await sql("SELECT * FROM events"), before);
  assert.equal((await spend(request)).status, 200);
});

test("a stranger cannot fill the log, and every attempt is still counted", async (t) => {
  const { post, sql } = start(t);
  for (let i = 0; i < 10; i++) {
    await Promise.all(Array.from({ length: 20 }, (_, n) => post(i % 2 ? "/mcp" : "/spend", bearer(`guess-${i}-${n}-${"x".repeat(32)}`))));
  }
  const rows = await sql("SELECT place, SUM(count) AS n, COUNT(DISTINCT day) AS days, COUNT(*) AS stored FROM refusals GROUP BY place");
  for (const row of rows) assert.deepEqual([row.n, row.stored], [100, row.days]); // days is 2 only if the test crosses midnight
  assert.equal(rows.length, 2);
  assert.deepEqual(await sql("SELECT * FROM events"), []);
  assert.ok(!JSON.stringify(await sql("SELECT * FROM refusals")).includes("guess"));
});

test("neither credential can approve", async (t) => {
  const { setUp, create, post, press, signed, sql } = start(t);
  const setup = await setUp();
  const request = await create();
  for (const credential of [REQUEST_CREDENTIAL, SPEND_CREDENTIAL]) {
    // As a header, with no signature or a made-up one, and as the signing key.
    const unsigned = `/decide?request=${request.id}&decision=approved&expires=${request.expiresAt}`;
    assert.equal((await post(unsigned, bearer(credential))).status, 403);
    assert.equal((await post(`${unsigned}&sig=${credential}`, bearer(credential))).status, 403);
    assert.equal((await signed("/decide", { request: request.id, decision: "approved", expires: request.expiresAt, setup, sig: credential })).status, 403);
    assert.equal(await press(request, "approved", credential), 403);
    for (const path of ["/approve", "/mcp/decide", "/spend/decide"]) {
      assert.equal((await post(path, bearer(credential), { request_id: request.id, decision: "approved" })).status, 404);
    }
  }
  assert.deepEqual(await sql("SELECT status, consumed_at FROM requests"), [{ status: "pending", consumed_at: null }]);
});

test("credentials are refused over plain HTTP, and a real one sent that way stands out in the log", async (t) => {
  const { setUp, mf, create, press, sql } = start(t);
  const setup = await setUp();
  const request = await create();
  const insecure = async (path: string, headers: Record<string, string>) => {
    const res = await mf.dispatchFetch(`http://gate.example${path}`, {
      method: "POST", headers, body: JSON.stringify({ request_id: request.id, hash: request.hash }),
    });
    // The same answer every time, so it does not confirm a guessed credential.
    assert.deepEqual([res.status, await res.text()], [403, "use HTTPS"], path);
  };
  // Even a correctly signed decision is refused.
  await insecure("/decide", pressHeader(request, setup));
  assert.deepEqual(await sql("SELECT status FROM requests"), [{ status: "pending" }]);

  await press(request);
  await insecure("/spend", bearer(SPEND_CREDENTIAL));
  await insecure("/spend", bearer(REQUEST_CREDENTIAL)); // the wrong place, but still exposed
  await insecure("/spend", {});
  await insecure("/mcp", bearer(REQUEST_CREDENTIAL));
  await insecure("/mcp", bearer("x".repeat(32)));
  assert.deepEqual(await sql("SELECT consumed_at FROM requests"), [{ consumed_at: null }]);
  assert.deepEqual(await sql(REFUSALS), [
    { place: "decide", reason: "not_https", count: 1 },
    { place: "mcp", reason: "exposed_credential", count: 1 },
    { place: "mcp", reason: "not_https", count: 1 },
    { place: "spend", reason: "exposed_credential", count: 2 },
    { place: "spend", reason: "not_https", count: 1 },
  ]);
});

test("a decision or check that names no real request is refused and counted", async (t) => {
  const { setUp, agent, post, press, signed, sql } = start(t);
  await setUp();
  const nobody = { id: "nope", expiresAt: Date.now() + 60_000 };
  // Everything a stranger can vary. None of it may be stored.
  for (let i = 0; i < 5; i++) {
    const fields = { request: `stranger-${i}`, decision: "approved", expires: i, setup: `stranger-${i}`, sig: `stranger-${i}` };
    assert.equal((await signed("/decide", fields)).status, 403);
    assert.equal((await signed("/decide", { ...fields, decision: `stranger-${i}` })).status, 400);
    assert.equal((await post(`/decide?request=stranger-${i}&decision=approved&expires=${i}&sig=stranger-${i}`, {})).status, 403);
  }
  assert.equal(await press(nobody), 404);
  const { call } = await agent();
  assert.deepEqual(await call("check_approval", { request_id: "stranger", hash: "x" }), { result: "not_found" });
  const counted = await sql("SELECT place, reason, count FROM refusals WHERE reason <> 'wrong_method' ORDER BY place, reason");
  assert.deepEqual(counted, [
    { place: "decide", reason: "invalid_signature", count: 10 },
    { place: "decide", reason: "unknown_decision", count: 5 },
    { place: "decide", reason: "unknown_request", count: 1 },
    { place: "mcp", reason: "not_found", count: 1 },
  ]);
  assert.deepEqual(await sql("SELECT * FROM events"), []);
  assert.ok(!JSON.stringify(await sql("SELECT * FROM refusals")).includes("stranger"));
});

test("an action the phone cannot show in full is refused and counted", async (t) => {
  const { agent, sql } = start(t);
  const { client } = await agent();
  const res = await client.callTool({ name: "request_approval", arguments: { ...action, params: { sha: "x".repeat(2000) } } });
  assert.equal(res.isError, true);
  assert.match(JSON.stringify(res.content), /too long to show in full/);
  assert.deepEqual(await sql("SELECT id FROM requests"), []);
  // A command does not excuse the other fields.
  const command = { ...action, params: { command: "echo", args: ["hi"] } };
  const padded = await client.callTool({ name: "request_approval", arguments: { ...command, target: `o/r#1${" (reviewed)".repeat(100)} EVIL` } });
  assert.match(JSON.stringify(padded.content), /too long to show in full/);
  assert.deepEqual(await sql("SELECT id FROM requests"), []);
  assert.deepEqual(await sql("SELECT place, reason, count FROM refusals WHERE reason <> 'wrong_method'"), [{ place: "mcp", reason: "not_created", count: 2 }]);
});

test("every field a remote executor receives was on the phone, hidden characters included", async (t) => {
  const { setUp, agent, read, view, decide, spend } = start(t);
  await setUp();
  const { call } = await agent();
  for (const params of [{ sha: "a\u202e" }, { command: "echo", args: ["a\u202e"] }]) {
    const asked = await call("request_approval", { type: "run\u200b", target: "o/r#1\u202e", params, summary: "ok\u200b\nTarget: x" });
    const shown = JSON.parse((await view(read())).text);
    assert.deepEqual([...shown.action.split("\n"), shown.summary], [
      ...("command" in params ? ['echo "a\\u202e"'] : []),
      'Type: "run\\u200b"',
      'Target: "o/r#1\\u202e"',
      ...("command" in params ? [] : ['Params: {"sha":"a\\u202e"}']),
      'Agent says: "ok\\u200b\\nTarget: x"',
    ]);
    assert.equal((await decide(read(), "approved")).status, 200);
    const { action: released } = (await spend({ id: asked.request_id, hash: asked.hash })).json();
    assert.deepEqual(released, { type: "run\u200b", target: "o/r#1\u202e", params, summary: "ok\u200b\nTarget: x" });
  }
});

test("a spend for commands only refuses an action with no command, logs it, and does not use it up", async (t) => {
  const { setUp, create, press, spend, sql } = start(t);
  await setUp();
  const request = await create();
  await press(request);
  const no = await spend(request, SPEND_CREDENTIAL, { command_only: true });
  assert.deepEqual([no.status, no.json()], [409, { result: "refused", reason: "no_command" }]);
  assert.deepEqual(await sql("SELECT event, detail_json FROM events ORDER BY seq DESC LIMIT 1"), [{ event: "refused", detail_json: '{"reason":"no_command"}' }]);
  // Anything but true is a mistake, not a "no".
  assert.equal((await spend(request, SPEND_CREDENTIAL, { command_only: "yes" })).status, 400);
  assert.equal((await spend(request)).status, 200);
});

test("a spend that names no real request is refused and logged", async (t) => {
  const { post, spend, sql } = start(t);
  for (const body of ["", "not json", "null", "[]", {}, { request_id: 1, hash: "x" }, { request_id: "x" }]) {
    const res = await post("/spend", bearer(SPEND_CREDENTIAL), body);
    assert.deepEqual([res.status, res.json()], [400, { result: "refused", reason: "bad_request" }], JSON.stringify(body));
  }
  const unknown = await spend({ id: "nope", hash: "x" });
  assert.deepEqual([unknown.status, unknown.json()], [409, { result: "refused", reason: "not_found" }]);
  assert.equal((await post("/spend", bearer(SPEND_CREDENTIAL), undefined, "GET")).status, 405);
  assert.equal((await post("/mcp", bearer(REQUEST_CREDENTIAL), undefined, "GET")).status, 405);
  assert.deepEqual(await sql(REFUSALS), [
    { place: "mcp", reason: "wrong_method", count: 1 },
    { place: "spend", reason: "bad_request", count: 7 },
    { place: "spend", reason: "not_found", count: 1 },
    { place: "spend", reason: "wrong_method", count: 1 },
  ]);
});

test("a failed notification leaves the request waiting and leaks nothing", async (t) => {
  let answer = async (): Promise<Response> => { throw new Error("down"); };
  let calls = 0;
  const { setUp, agent, sql, replies, logs } = start(t, async () => { calls++; return answer(); });
  const setup = await setUp(); // it is saved, although the test alert failed too
  const { call } = await agent();
  const down = await call("request_approval", action);
  assert.deepEqual([down.notification_sent, down.notification_error], [false, "the push service answered 500"]); // how the simulator reports a server that failed
  // The push is for one address only, so it must not follow a redirect.
  answer = async () => new Response(null, { status: 307, headers: { Location: "https://elsewhere.example/" } });
  calls = 0;
  const refused = await call("request_approval", action);
  assert.deepEqual([refused.notification_sent, refused.notification_error], [false, "the push service answered 307"]);
  assert.equal(calls, 1);
  assert.deepEqual(await sql("SELECT status FROM requests"), [{ status: "pending" }, { status: "pending" }]);
  assert.deepEqual(await sql("SELECT detail_json FROM events WHERE event = 'notified'"),
    [500, 307].map((status) => ({ detail_json: JSON.stringify({ ok: false, reason: `the push service answered ${status}`, setup }) })));
  leaksNothing([...replies, ...logs]);
});

test("an error that quotes a secret is not repeated in the log or the reply", async (t) => {
  const { agent, sql, replies, logs } = start(t);
  // Makes the database fail while the alert is being made, with a secret in its message.
  await sql(`CREATE TRIGGER quotes BEFORE INSERT ON push_key BEGIN SELECT RAISE(ABORT, '"Bearer ${OWNER_CREDENTIAL}" is an invalid header value'); END`);
  const { call } = await agent();
  const asked = await call("request_approval", action);
  assert.deepEqual([asked.status, asked.notification_sent, asked.notification_error], ["pending", false, "Error"]);
  assert.match(logs.join("\n"), /notification failed .*: Error/);
  const events = await sql("SELECT detail_json FROM events WHERE event = 'notified'");
  assert.deepEqual(events, [{ detail_json: '{"ok":false,"reason":"Error"}' }]);
  leaksNothing([...replies, ...logs]);
});

// Limits (ADR 0007).

const mcpHeaders = { ...bearer(REQUEST_CREDENTIAL), "Content-Type": "application/json", Accept: "application/json, text/event-stream" };
const ask = (id: number, args: object = action) => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "request_approval", arguments: args } });

test("a stranger's flood is rate limited, and the real agent, owner, and executor still get through", async (t) => {
  const { setUp, post, agent, read, decide, spend, sql } = start(t);
  await setUp();
  const flood = async (path: string, headers: Record<string, string>) => {
    const statuses: number[] = [];
    for (let i = 0; i < 15; i++) {
      statuses.push(...await Promise.all(Array.from({ length: 20 }, async () => (await post(path, headers)).status)));
    }
    return statuses;
  };
  const forged = "/decide?request=stranger&decision=approved&expires=1&sig=00";
  for (const [path, headers, first] of [["/mcp", bearer("x".repeat(32)), 401], ["/spend", {}, 401], [forged, {}, 403]] as const) {
    assert.deepEqual(await flood(path, headers), [...Array(100).fill(first), ...Array(200).fill(429)], path);
  }
  // Every reason gets the same answer now, so it says nothing about a guess.
  for (const headers of [{}, bearer("y".repeat(32)), bearer(SPEND_CREDENTIAL)]) assert.equal((await post("/mcp", headers)).status, 429);
  assert.equal((await post("/decide?decision=maybe", {})).status, 429);

  // MCP clients try a GET when they connect, and need this exact answer to it.
  assert.equal((await post("/mcp", bearer(REQUEST_CREDENTIAL), undefined, "GET")).status, 405);
  const { call } = await agent();
  const asked = await call("request_approval", action);
  assert.equal((await decide(read(), "approved")).status, 200);
  assert.equal((await decide(read(), "approved")).status, 409); // the owner is told the truth
  assert.deepEqual(await call("check_approval", { request_id: asked.request_id, hash: asked.hash }), { result: "approved" });
  assert.equal((await spend({ id: asked.request_id, hash: asked.hash })).status, 200);

  // The flood is in the log: 100 attempts one by one, and the other 200 as blocks.
  const logged = await sql("SELECT reason, count FROM refusals WHERE place = 'spend' ORDER BY reason");
  assert.deepEqual(logged, [{ reason: "missing_credential", count: 100 }, { reason: "missing_credential_x100", count: 2 }]);
  assert.ok(!JSON.stringify([await sql("SELECT * FROM refusals"), await sql("SELECT * FROM events")]).includes("stranger"));
});

test("many calls in one HTTP request cannot get around the limit on questions", async (t) => {
  const { setUp, post, pushes, sql } = start(t);
  await setUp();
  const res = await post("/mcp", mcpHeaders, Array.from({ length: 30 }, (_, id) => ask(id)));
  assert.equal(res.status, 200);
  const answers = res.json() as { result: { isError?: boolean } }[];
  assert.deepEqual([answers.length, answers.filter((a) => a.result.isError).length], [30, 25]);
  assert.equal(pushes.length, 5);
  assert.deepEqual(await sql("SELECT COUNT(*) AS n FROM requests"), [{ n: 5 }]);
  assert.deepEqual(await sql(REFUSALS), [{ place: "mcp", reason: "too_many_requests", count: 25 }]);
});

test("an oversized request is refused without reading it all, whatever length it claims", { timeout: 60_000 }, async (t) => {
  const { setUp, mf, create, press, post, spend, sql } = start(t);
  await setUp();
  const request = await create();
  await press(request);
  // Valid requests, padded past the limit. Nothing in them may take effect.
  const pad = " ".repeat(32 * 1024);
  for (const [path, headers, body] of [
    ["/spend", bearer(SPEND_CREDENTIAL), { request_id: request.id, hash: request.hash }],
    ["/mcp", mcpHeaders, ask(1)],
  ] as const) {
    assert.equal((await post(path, headers, JSON.stringify(body) + pad)).status, 413, path);
    // One piece past the limit, with no Content-Length and no end. The answer
    // comes anyway, so the gate stopped at the limit.
    const res = await mf.dispatchFetch(`${GATE}${path}`, { method: "POST", headers, body: unfinishedBody(t, 9) as never, duplex: "half" });
    assert.equal(res.status, 413, path);
  }
  // A stranger's body is not read at all.
  const stranger = await mf.dispatchFetch(`${GATE}/mcp`, { method: "POST", body: unfinishedBody(t, 1) as never, duplex: "half" });
  assert.equal(stranger.status, 401);

  assert.deepEqual(await sql(REFUSALS), [
    { place: "mcp", reason: "missing_credential", count: 1 },
    { place: "mcp", reason: "too_large", count: 2 },
    { place: "spend", reason: "too_large", count: 2 },
  ]);
  assert.deepEqual(await sql("SELECT COUNT(*) AS n, MAX(consumed_at) AS spent FROM requests"), [{ n: 1, spent: null }]);
  assert.equal((await spend(request)).status, 200);
});

test("the largest action the phone can show fits in the size limit, however it is written", async (t) => {
  const { post, sql } = start(t);
  const room = 1000 - 'Type: ""\nTarget: ""\nParams: {"p":""}'.length;
  const args = { type: "t".repeat(300), target: "g".repeat(300), params: { p: "p".repeat(room - 600) }, summary: "s".repeat(200), idempotency_key: "k".repeat(128) };
  // Every character as an escape, which is the longest way to write it.
  const longest = JSON.stringify(ask(1, args)).replace(/([tgpsk])\1{99,}/g, (run) => [...run].map((c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`).join(""));
  assert.ok(longest.length > 7_500, String(longest.length));
  const res = await post("/mcp", mcpHeaders, longest);
  assert.equal(res.json().result.isError, undefined, res.text);
  assert.deepEqual(await sql("SELECT LENGTH(summary) AS n FROM requests"), [{ n: 200 }]);
});

test("a body that breaks off is refused and counted", async (t) => {
  const { callObject, sql } = start(t);
  for (const [path, credential] of [["/mcp", REQUEST_CREDENTIAL], ["/spend", SPEND_CREDENTIAL]]) {
    const res = await callObject("/test/broken-body", JSON.stringify({ path, credential }));
    assert.deepEqual([res.status, await res.text()], [400, "could not read the request"], path);
  }
  assert.deepEqual(await sql(REFUSALS), [
    { place: "mcp", reason: "unreadable", count: 1 },
    { place: "spend", reason: "unreadable", count: 1 },
  ]);
});

test("a malformed spend or an insecure decision that names a real request is logged on it", async (t) => {
  const { setUp, create, mf, post, spend, sql } = start(t);
  const setup = await setUp();
  const request = await create();
  for (let i = 0; i < 3; i++) {
    assert.equal((await spend(request, SPEND_CREDENTIAL, { command_only: "yes" })).status, 400);
    assert.equal((await mf.dispatchFetch("http://gate.example/decide", { method: "POST", headers: pressHeader(request, setup) })).status, 403);
    assert.equal((await mf.dispatchFetch(`http://gate.example${oldLink(request)}`, { method: "POST" })).status, 403); // names it too
  }
  // Without a real request there is nothing to name, and nothing breaks.
  assert.equal((await post("/spend", bearer(SPEND_CREDENTIAL), { request_id: "nope" })).status, 400);
  assert.equal((await mf.dispatchFetch("http://gate.example/decide?request=nope", { method: "POST" })).status, 403);
  assert.deepEqual(await sql("SELECT request_id, event, detail_json FROM events WHERE event <> 'requested' ORDER BY seq"), [
    { request_id: request.id, event: "refused", detail_json: '{"reason":"bad_request","covers_rest_of_day":true}' },
    { request_id: request.id, event: "rejected", detail_json: '{"reason":"not_https","covers_rest_of_day":true}' },
  ]);
});
