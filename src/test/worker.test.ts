import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ApprovalRequest } from "../approvals.js";
import { decisionUrl } from "../notify.js";
import { SECRET, simulate } from "./simulator.js";

const action = { type: "merge_pr", target: "o/r#1", params: {}, summary: "merge" };

// The same link the phone's button carries.
const link = (request: ApprovalRequest, decision: "approved" | "denied", secret = SECRET) =>
  decisionUrl({ server: "", topic: "", publicBaseUrl: "https://gate.example", secret }, request, decision);

function start(t: TestContext, worker: "test" | "deployed", bindings?: Record<string, string>, dataDir?: string) {
  const { mf, callObject } = simulate(worker, bindings, dataDir);
  t.after(() => mf.dispose());
  return {
    mf,
    callObject,
    press: async (url: string, method = "POST") => (await mf.dispatchFetch(url, { method })).status,
    create: async () => (await callObject("/test/create", JSON.stringify(action))).json() as Promise<ApprovalRequest>,
    sql: async (query: string) => (await callObject("/test/sql", query)).json(),
  };
}

test("the Worker stores a signed decision, and refuses and logs a forged one", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "worker-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { mf, press, create, sql } = start(t, "test", undefined, dir);
  const request = await create();
  const state = "SELECT status, approver_id FROM requests";
  const log = "SELECT event, actor_id, detail_json FROM events ORDER BY seq";

  // The attacks: guess the key, turn the Deny link into an approval, move the
  // expiry, and send no usable signature.
  const forged = [link(request, "approved", "x".repeat(32))];
  for (const [name, value] of [["decision", "approved"], ["expires", String(request.expiresAt + 1)], ["sig", "zz"], ["sig", ""]]) {
    const url = new URL(link(request, "denied"));
    url.searchParams.set(name, value);
    forged.push(url.href);
  }
  for (const url of forged) assert.equal(await press(url), 403, url);
  assert.deepEqual(await sql(state), [{ status: "pending", approver_id: null }]);

  // Opening the link is not a decision, so a link preview cannot approve.
  assert.equal(await press(link(request, "approved"), "GET"), 404);

  assert.equal(await press(link(request, "approved")), 200);
  const approved = [{ status: "approved", approver_id: "owner" }];
  assert.deepEqual(await sql(state), approved);
  const rejected = { event: "rejected", actor_id: null, detail_json: '{"reason":"invalid signature"}' };
  const events = await sql(log) as { event: string }[];
  assert.deepEqual(events.slice(1), [
    ...forged.map(() => rejected),
    { event: "decided", actor_id: "owner", detail_json: '{"decision":"approved","via":"phone"}' },
  ]);

  // The decision is on disk: after a restart it is still there, and final.
  await mf.dispose();
  const again = start(t, "test", undefined, dir);
  assert.deepEqual(await again.sql(log), events);
  assert.equal(await again.press(link(request, "denied")), 409);
  assert.deepEqual(await again.sql(state), approved);
});

test("the deployed Worker answers nothing except a decision", async (t) => {
  const { press, callObject } = start(t, "deployed");
  for (const path of ["/", "/create", "/check", "/consume", "/mcp", "/decide/", "/test/create", "/test/sql", "/test/case"]) {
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

const badSecrets: [string, Record<string, string>][] = [
  ["missing", {}],
  ["empty", { WEBHOOK_SECRET: "" }],
  ["one character too short", { WEBHOOK_SECRET: SECRET.slice(1) }],
];
for (const [name, bindings] of badSecrets) {
  test(`the Worker refuses everything when WEBHOOK_SECRET is ${name}`, async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "worker-test-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const good = start(t, "test", undefined, dir);
    const request = await good.create();
    await good.mf.dispose();

    // The attack: a weak or empty key can be guessed, so sign with it.
    const url = link(request, "approved", bindings.WEBHOOK_SECRET ?? "");
    const bad = start(t, "test", bindings, dir);
    assert.equal(await bad.press(url), 503);
    assert.equal(await bad.press("https://gate.example/"), 503);
    // The object refuses as well, in case something other than the Worker calls it.
    await assert.rejects(bad.callObject(new URL(url).pathname + new URL(url).search), /WEBHOOK_SECRET/);
    await bad.mf.dispose();

    const after = start(t, "test", undefined, dir);
    assert.deepEqual(await after.sql("SELECT status FROM requests"), [{ status: "pending" }]);
  });
}
