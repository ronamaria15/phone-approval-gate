import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ApprovalRequest } from "../approvals.js";
import { pressHeader, start as startGate } from "./phone.js";
import { CONFIG, REQUEST_CREDENTIAL, SECRET, SPEND_CREDENTIAL, simulate } from "./simulator.js";

const action = { type: "merge_pr", target: "o/r#1", params: {}, summary: "merge" };

function start(t: TestContext, worker: "test" | "deployed", bindings?: Record<string, string>, dataDir?: string) {
  const { mf, callObject } = simulate(worker, { bindings, dataDir });
  t.after(() => mf.dispose());
  return {
    mf,
    callObject,
    press: async (url: string, method = "POST", headers = {}) => (await mf.dispatchFetch(url, { method, headers })).status,
    create: async () => (await callObject("/test/create", JSON.stringify(action))).json() as Promise<ApprovalRequest>,
    sql: async (query: string) => (await callObject("/test/sql", query)).json(),
  };
}

test("the Worker stores a signed decision, and refuses and logs a forged one", async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), "worker-test-"));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const { mf, setUp, create, press, signed, send, sql } = startGate(t, { dataDir });
  const setup = await setUp();
  const request = await create();
  const state = "SELECT status, approver_id FROM requests";
  const log = "SELECT event, actor_id, detail_json FROM events ORDER BY seq";

  // The attacks: guess the key, turn the Deny signature into an approval, move
  // the expiry, and send no usable signature.
  assert.equal(await press(request, "approved", "x".repeat(32)), 403);
  const denied = Object.fromEntries(new URLSearchParams(pressHeader(request, setup, "denied").Authorization.slice("Signed ".length)));
  const changes: Record<string, string | number>[] = [{ decision: "approved" }, { expires: request.expiresAt + 1 }, { sig: "zz" }, { sig: "" }];
  for (const change of changes) {
    assert.equal((await signed("/decide", { ...denied, ...change })).status, 403, JSON.stringify(change));
  }
  assert.deepEqual(await sql(state), [{ status: "pending", approver_id: null }]);

  // Only a POST is a decision, so opening an address cannot approve.
  assert.equal((await send("/decide", pressHeader(request, setup), undefined, "GET")).status, 404);

  assert.equal(await press(request), 200);
  const approved = [{ status: "approved", approver_id: "owner" }];
  assert.deepEqual(await sql(state), approved);
  const rejected = { event: "rejected", actor_id: null, detail_json: '{"reason":"invalid signature"}' };
  const events = await sql(log);
  assert.deepEqual(events.slice(1), [
    ...Array(5).fill(rejected),
    { event: "decided", actor_id: "owner", detail_json: JSON.stringify({ decision: "approved", via: "phone", setup }) },
  ]);

  // The decision is on disk: after a restart it is still there, and final.
  await mf.dispose();
  const again = startGate(t, { dataDir });
  assert.deepEqual(await again.sql(log), events);
  assert.equal((await again.send("/decide", pressHeader(request, setup, "denied"))).status, 409);
  assert.deepEqual(await again.sql(state), approved);
});

test("the deployed Worker answers nothing at any other address", async (t) => {
  const { press, callObject } = start(t, "deployed");
  for (const path of ["/", "/create", "/check", "/consume", "/mcp/", "/spend/", "/decide/", "/test/create", "/test/sql", "/test/case"]) {
    for (const method of ["GET", "POST"]) {
      assert.equal(await press(`https://gate.example${path}`, method), 404, `${method} ${path}`);
    }
  }
  // The test-only calls are not in the deployed code, even inside the object:
  // it reads them as decisions, and refuses.
  for (const path of ["/test/create", "/test/sql", "/test/case"]) {
    assert.equal((await callObject(path, JSON.stringify(action))).status, 400, path);
  }
});

// The other tests use a bundle with extra calls. This one checks that asking
// and spending also work in the exact file that will be deployed.
test("the deployed Worker offers its tools and answers a spend", async (t) => {
  const { mf } = start(t, "deployed");
  const post = async (path: string, credential: string, body: unknown) => (await mf.dispatchFetch(`https://gate.example${path}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${credential}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify(body),
  })).json() as Promise<any>;
  const { result } = await post("/mcp", REQUEST_CREDENTIAL, { jsonrpc: "2.0", id: 1, method: "tools/list" });
  assert.deepEqual(result.tools.map((tool: { name: string }) => tool.name), ["request_approval", "check_approval"]);
  assert.deepEqual(await post("/spend", SPEND_CREDENTIAL, { request_id: "nope", hash: "x" }), { result: "refused", reason: "not_found" });
});

const without = (name: string) => Object.fromEntries(Object.entries(CONFIG).filter(([key]) => key !== name));
const SECRETS = ["WEBHOOK_SECRET", "REQUEST_CREDENTIAL", "SPEND_CREDENTIAL", "OWNER_CREDENTIAL"];
const badConfigs: [string, Record<string, string>, string][] = [
  ...SECRETS.flatMap((name): [string, Record<string, string>, string][] => [
    [`${name} is missing`, without(name), name],
    [`${name} is empty`, { ...CONFIG, [name]: "" }, name],
    [`${name} is one character too short`, { ...CONFIG, [name]: CONFIG[name].slice(1) }, name],
  ]),
  // A stray newline would make two equal secrets look different.
  ["a credential ends in a newline", { ...CONFIG, REQUEST_CREDENTIAL: `${SECRET}\n` }, "REQUEST_CREDENTIAL"],
  // Sharing a value would let an agent spend, sign its own approval, or set up
  // a phone of its own.
  ...SECRETS.flatMap((name, i) => SECRETS.slice(i + 1).map((other): [string, Record<string, string>, string] =>
    [`${other} is the same as ${name}`, { ...CONFIG, [other]: CONFIG[name] }, "different"])),
  ["PUBLIC_BASE_URL is missing", without("PUBLIC_BASE_URL"), "PUBLIC_BASE_URL"],
  ["PUBLIC_BASE_URL is not HTTPS", { ...CONFIG, PUBLIC_BASE_URL: "http://gate.example" }, "PUBLIC_BASE_URL"],
];

test("the Worker refuses everything when a secret is missing, weak, or shared", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "worker-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const good = startGate(t, { dataDir: dir });
  const setup = await good.setUp();
  const request = await good.create(action);
  await good.mf.dispose();

  for (const [name, bindings, mentions] of badConfigs) {
    await t.test(name, async (t) => {
      // The attack: a weak or empty key can be guessed, so sign with it.
      const headers = pressHeader(request, setup, "approved", bindings.WEBHOOK_SECRET ?? "");
      const bad = start(t, "test", bindings, dir);
      assert.equal(await bad.press("https://gate.example/decide", "POST", headers), 503);
      assert.equal(await bad.press("https://gate.example/"), 503);
      assert.equal(await bad.press("https://gate.example/setup", "GET"), 503);
      const health = await bad.mf.dispatchFetch("https://gate.example/health");
      assert.equal((await health.json() as { status: string }).status, "not configured");
      for (const [path, credential] of [["/mcp", bindings.REQUEST_CREDENTIAL], ["/spend", bindings.SPEND_CREDENTIAL]]) {
        const res = await bad.mf.dispatchFetch(`https://gate.example${path}`, {
          method: "POST",
          headers: { Authorization: `Bearer ${(credential ?? "").trim()}` },
          body: "{}",
        });
        assert.equal(res.status, 503, path);
        assert.equal(await res.text(), "gate is not configured");
      }
      // The object refuses as well, in case something other than the Worker
      // calls it. Its error names the setting, and never shows a value.
      await assert.rejects(bad.callObject("/decide"), (err: Error) => {
        assert.match(err.message, new RegExp(mentions));
        for (const value of Object.values(bindings)) assert.ok(value.length < 30 || !err.message.includes(value));
        return true;
      });
    });
  }

  const after = start(t, "test", undefined, dir);
  assert.deepEqual(await after.sql("SELECT status FROM requests"), [{ status: "pending" }]);
});
