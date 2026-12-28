import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Action } from "../approvals.js";
import { fakeGitHub, MERGE } from "./fake-github.js";
import { phoneOf, start } from "./phone.js";
import { COMMIT, CONFIG, OWNER_CREDENTIAL, REQUEST_CREDENTIAL, SECRET } from "./simulator.js";

// The gate takes only merges, which it carries out itself (ADR 0019).
const REFUSALS = "SELECT place, reason, count FROM refusals ORDER BY place, reason";
const ONLY_MERGES = /^The owner was not asked: this gate only merges pull requests, with the type merge_pr\. For anything else, ask the owner in the chat/;

function gateFor(t: TestContext, bindings: Record<string, string> = {}) {
  const github = fakeGitHub(t);
  const gate = start(t, { bindings: { ...CONFIG, ...MERGE, ...bindings }, github: github.answer });
  const merge = (number: number, commit: string) => ({ type: "merge_pr", target: `${github.name}#${number}`, params: { commit }, summary: "Please merge" });
  return { github, gate, merge };
}

const COMMAND: Action = { type: "run_command", target: "server", params: { command: "rm", args: ["-rf", "my files"] }, summary: "Just listing" };
const EARLY_MERGE: Action = { type: "merge_pr", target: "Owner-1/My.repo#1", params: { commit: "a".repeat(40) }, summary: "merge" };

test("any type but merge_pr is refused before the owner is asked, however close it looks", async (t) => {
  const { github, gate, merge } = gateFor(t);
  await gate.setUp();
  const good = merge(1, github.open(1));
  const types = ["run_command", "Merge_PR", "merge_pr ", " merge_pr", "merge_pr\n", "merge_pr\0", "merge-pr", "m\u0435rge_pr", "merge_pr\u200b", "merge_pull_request", "deploy", ""];
  for (const type of types) assert.match(await gate.call("request_approval", { ...good, type }), ONLY_MERGES, JSON.stringify(type));
  assert.match(await gate.call("request_approval", COMMAND), ONLY_MERGES);
  assert.deepEqual([github.calls, gate.pushes, await gate.sql("SELECT id FROM requests")], [[], [], []]);
  assert.deepEqual(await gate.sql(REFUSALS), [{ place: "mcp", reason: "not_a_merge", count: types.length + 1 }]);
});

test("a flood of other requests neither blocks a real one nor fills the log", { timeout: 60_000 }, async (t) => {
  const { github, gate, merge } = gateFor(t);
  await gate.setUp();
  for (let i = 0; i < 250; i++) assert.match(await gate.call("request_approval", { ...COMMAND, target: `junk ${i}` }), ONLY_MERGES);
  assert.deepEqual(await gate.sql(REFUSALS), [{ place: "mcp", reason: "not_a_merge", count: 100 }, { place: "mcp", reason: "not_a_merge_x100", count: 2 }]);
  assert.deepEqual(await gate.sql("SELECT * FROM events"), []);
  // Nothing that the caller sent is stored.
  assert.ok(!JSON.stringify(await gate.sql("SELECT * FROM refusals")).includes("junk"));
  const asked = JSON.parse(await gate.call("request_approval", merge(1, github.open(1))));
  assert.equal(asked.notification_sent, true);
  assert.match((await gate.decide(gate.read(), "approved")).text, /MERGED into main\.$/);
  // Past the limit on questions, the advice is still to ask in the chat, not to try later.
  await gate.sql("UPDATE requests SET created_at = 9e15");
  assert.match(await gate.call("request_approval", COMMAND), ONLY_MERGES);
});

test("while merging is off, every request is refused, and a retry too", async (t) => {
  for (const bindings of [CONFIG, { ...CONFIG, ...MERGE, MERGE_REPOS: "" }]) {
    const gate = start(t, { bindings });
    await gate.setUp();
    await gate.old(EARLY_MERGE, "earlier");
    await gate.sql(`INSERT INTO events (request_id, event, detail_json, at) VALUES ('earlier', 'merge_ready', '{"title":"t","files":1,"checks":["test"]}', 1)`);
    for (const more of [{}, { idempotency_key: "a-new-attempt" }, { idempotency_key: "key-of-earlier" }]) {
      assert.match(await gate.call("request_approval", { ...EARLY_MERGE, ...more }), /^The owner was not asked: merging is not set up, or a setting for it is wrong/, JSON.stringify(more));
    }
    assert.match(await gate.call("request_approval", COMMAND), ONLY_MERGES);
    assert.deepEqual([gate.pushes, await gate.sql("SELECT id FROM requests")], [[], [{ id: "earlier" }]]);
    // The request that a retry names has it in its own log, and a flood adds no more.
    for (let i = 0; i < 120; i++) await gate.call("request_approval", { ...EARLY_MERGE, idempotency_key: "key-of-earlier" });
    assert.deepEqual(await gate.sql("SELECT request_id, detail_json FROM events WHERE event = 'refused'"),
      [{ request_id: "earlier", detail_json: '{"reason":"merge_not_possible","covers_rest_of_day":true}' }]);
    assert.deepEqual(await gate.sql(REFUSALS), [{ place: "mcp", reason: "merge_not_possible", count: 100 },
      { place: "mcp", reason: "merge_not_possible_x100", count: 1 }, { place: "mcp", reason: "not_a_merge", count: 1 }]);
  }
});

test("a request from before can be read and denied, but no signature can approve it", async (t) => {
  const { github, gate } = gateFor(t);
  const setup = await gate.setUp();
  const reason = "the gate only merges, so this request cannot be approved";
  for (const [id, action] of [["command", COMMAND], ["early-merge", EARLY_MERGE]] as const) {
    const request = await gate.old(action, id);
    const alert = gate.alertFor(request);
    const shown = JSON.parse((await gate.view(alert)).text);
    assert.equal(shown.status, "pending");
    assert.equal(shown.pull, undefined);
    assert.equal(shown.action, `Type: "${action.type}"\nTarget: "${action.target}"\nParams: ${JSON.stringify(action.params)}`);

    for (let i = 0; i < 2; i++) {
      const { status, text } = await gate.decide(alert, "approved");
      assert.deepEqual([status, text], [409, reason]);
    }
    assert.deepEqual(await gate.sql(`SELECT status, consumed_at FROM requests WHERE id = '${id}'`), [{ status: "pending", consumed_at: null }]);
    assert.deepEqual(await gate.sql(`SELECT event, detail_json FROM events WHERE request_id = '${id}' AND event <> 'requested'`),
      Array(2).fill({ event: "rejected", detail_json: JSON.stringify({ reason, setup }) }));

    // The page offers no Approve, and says why. Deny still works.
    const phone = await phoneOf(gate);
    await phone.receive(alert);
    const page = await phone.tap(id);
    await page.until(/^The gate only merges pull requests/);
    page.pass(1000);
    assert.deepEqual([page.find.approved.hidden, page.find.denied.hidden, page.find.denied.disabled, page.verdict], [true, false, false, "problem: Cannot be approved"]);
    await page.press("denied");
    assert.equal(page.verdict, "denied: Denied");
    assert.deepEqual(JSON.parse(await gate.call("check_approval", { request_id: id, hash: request.hash })), { result: "denied" });
  }
  assert.deepEqual(github.calls, []);
});

test("an approval from before is never answered as approved, and its key gets no yes either", async (t) => {
  const { github, gate } = gateFor(t);
  await gate.setUp();
  for (const [id, action] of [["command", COMMAND], ["early-merge", EARLY_MERGE]] as const) {
    const request = await gate.old(action, id, "approved");
    const { result, reason } = JSON.parse(await gate.call("check_approval", { request_id: id, hash: request.hash }));
    assert.equal(result, "refused");
    assert.match(reason, /only merges.*ask the owner in the chat/);
    const retry = await gate.call("request_approval", { ...action, idempotency_key: `key-of-${id}` });
    assert.doesNotMatch(retry, /approved"/);
    // A merge does not belong in the chat, so the agent learns how to ask for it again.
    for (const answer of [reason, retry]) {
      assert.equal(/\. To merge, make a new request with a new idempotency_key\. For anything else, ask the owner in the chat/.test(answer), action.type === "merge_pr", answer);
    }
    assert.throws(() => JSON.parse(retry));
    assert.deepEqual((await gate.sql(`SELECT detail_json FROM events WHERE request_id = '${id}' AND event = 'refused'`)),
      [{ detail_json: '{"reason":"not_a_merge","covers_rest_of_day":true}' }]);
    // The page shows it as what it is, and not as a success.
    const phone = await phoneOf(gate);
    await phone.receive(gate.alertFor(request));
    const page = await phone.tap(id);
    await page.until(/^Recorded: APPROVED/);
    assert.deepEqual([page.verdict, page.countdown], ["problem: Approved, but no merge", null]);
  }
  assert.deepEqual([github.calls, gate.pushes], [[], []]);
});

test("SPEND_CREDENTIAL has no effect, whatever it holds, and opens nothing", async (t) => {
  const spare = "p".repeat(32);
  for (const value of [undefined, "", "short", spare, SECRET, REQUEST_CREDENTIAL, OWNER_CREDENTIAL]) {
    const { github, gate, merge } = gateFor(t, value === undefined ? {} : { SPEND_CREDENTIAL: value });
    assert.deepEqual(JSON.parse((await gate.send("/health", {}, undefined, "GET")).text), { status: "ok", commit: COMMIT, merging: "on" }, value);
    await gate.setUp();
    const asked = JSON.parse(await gate.call("request_approval", merge(1, github.open(1))));
    assert.doesNotMatch(gate.logs.join("\n"), /SPEND/);
    if (value === spare) {
      const caller = { Authorization: `Bearer ${spare}` };
      const body = { request_id: asked.request_id, hash: asked.hash };
      for (const [path, status] of [["/spend", 404], ["/mcp", 401], ["/setup/list", 401], ["/setup/save", 401], ["/decide", 400], ["/approve/show", 403]] as const) {
        assert.equal((await gate.send(path, caller, body)).status, status, path);
      }
      assert.equal((await gate.decide(gate.read(), "approved", { sig: spare })).status, 403);
      // An old Worker can still pass this on to a new object while a deploy goes on.
      assert.equal((await gate.callObject("/spend", JSON.stringify(body), "gate", caller)).status, 400);
      assert.deepEqual(await gate.sql("SELECT status, consumed_at FROM requests"), [{ status: "pending", consumed_at: null }]);
    }
    assert.match((await gate.decide(gate.read(), "approved")).text, /MERGED into main\.$/);
  }
});

test("a merge that waits while a new version starts is still merged once", async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), "only-merges-"));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const github = fakeGitHub(t);
  const open = () => start(t, { bindings: { ...CONFIG, ...MERGE }, github: github.answer, dataDir });
  const before = open();
  await before.setUp();
  await before.call("request_approval", { type: "merge_pr", target: `${github.name}#1`, params: { commit: github.open(1) }, summary: "s" });
  const alert = before.read();
  await before.mf.dispose();
  const after = open();
  assert.match((await after.decide(alert, "approved")).text, /MERGED into main\.$/);
  assert.equal((await after.decide(alert, "approved")).status, 409);
  assert.equal(github.git(["rev-list", "--count", "--merges", "main"]), "1");
});

test("OWNER_ID and OWNER_NAME are not read, and a database with another owner goes on working", async (t) => {
  const { github, gate, merge } = gateFor(t, { OWNER_ID: "rona", OWNER_NAME: "Rona" });
  assert.deepEqual(await gate.sql("SELECT id, display_name FROM users"), [{ id: "owner", display_name: "Owner" }]);
  await gate.sql("INSERT INTO users VALUES ('rona', 'Rona', 1)"); // from the version that read them
  await gate.setUp();
  await gate.call("request_approval", merge(1, github.open(1)));
  assert.match((await gate.decide(gate.read(), "approved")).text, /MERGED/);
  assert.deepEqual(await gate.sql("SELECT approver_id FROM requests"), [{ approver_id: "owner" }]);
  assert.deepEqual(await gate.sql("SELECT actor_id FROM events WHERE event = 'decided'"), [{ actor_id: "owner" }]);
});

test("the tools say that the gate only merges, where to ask about anything else, and not to poll", async (t) => {
  for (const bindings of [CONFIG, { ...CONFIG, ...MERGE }]) {
    const gate = start(t, { bindings });
    const { text } = await gate.send("/mcp", { Authorization: `Bearer ${REQUEST_CREDENTIAL}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      { jsonrpc: "2.0", id: 1, method: "tools/list" });
    const [ask, check] = JSON.parse(text).result.tools;
    assert.match(ask.description, /only merges/);
    assert.match(ask.description, /anything else, ask the owner in the chat/);
    assert.match(ask.description, /end your turn/);
    assert.match(check.description, /once/);
    assert.match(check.description, /pending.*end your turn/);
    assert.doesNotMatch(text, /command|executor|\bwait\b/i);
  }
});
