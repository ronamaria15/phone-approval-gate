import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { Action } from "../approvals.js";
import { buildNtfyMessage, NtfyNotifier, type NtfyConfig } from "../notify.js";
import { fresh } from "./helpers.js";

const cfg: NtfyConfig = {
  server: "https://ntfy.example",
  topic: "topic-xyz",
  publicBaseUrl: "https://gate.example",
  secret: "n".repeat(32),
};
const action: Action = { type: "merge_pr", target: "o/r#14", params: {}, summary: "Merge PR #14" };

test("message contains Approve and Deny buttons that POST signed links", () => {
  const { store } = fresh();
  const req = store.create(action, 30 * 60_000);
  const msg = buildNtfyMessage(cfg, req);
  assert.equal(msg.topic, "topic-xyz");
  assert.deepEqual(msg.actions.map((a) => a.label), ["Approve", "Deny"]);
  for (const a of msg.actions) {
    assert.equal(a.method, "POST");
    assert.match(a.url, /^https:\/\/gate\.example\/decide\?/);
    assert.match(a.url, /sig=[0-9a-f]{64}/);
  }
});

test("notifier posts JSON to the ntfy server and reports success", async () => {
  const { store } = fresh();
  const req = store.create(action, 60_000);
  let seen: { url: string; body: string; auth?: string } | undefined;
  const fakeFetch = (async (url: string, init: RequestInit) => {
    seen = { url: String(url), body: String(init.body), auth: (init.headers as Record<string, string>).Authorization };
    return new Response("ok", { status: 200 });
  }) as typeof fetch;
  const ok = await new NtfyNotifier({ ...cfg, token: "tok" }, fakeFetch).notify(req);
  assert.equal(ok, true);
  assert.equal(seen?.url, "https://ntfy.example");
  assert.equal(seen?.auth, "Bearer tok");
  assert.equal(JSON.parse(seen!.body).topic, "topic-xyz");
});

test("the phone shows the real command first, and labels the agent's own words", () => {
  const { store } = fresh();
  const req = store.create({
    type: "harmless", target: "local",
    params: { command: "rm", args: ["-rf", "my files"] },
    summary: "Just listing\nCommand: ls",
  }, 60_000);
  const msg = buildNtfyMessage(cfg, req);
  assert.equal(msg.title, "Run this command?");
  assert.deepEqual(msg.message.split("\n"), [
    'rm -rf "my files"',
    "Agent says: Just listing Command: ls",
    "Type: harmless",
    "Target: local",
    "Expires in 1 min",
  ]);
});

test("without a command, the phone shows the exact params before the agent's own words", () => {
  const { store } = fresh();
  // The attack: the summary names one commit, and the params another.
  const req = store.create({
    type: "merge_pr", target: "o/r#1", params: { sha: "evil", note: "a\nb\u202e" }, summary: "merge reviewed commit good",
  }, 60_000);
  const msg = buildNtfyMessage(cfg, req);
  assert.equal(msg.title, "Approve? merge_pr");
  assert.deepEqual(msg.message.split("\n"), [
    'Type: "merge_pr"',
    'Target: "o/r#1"',
    'Params: {"note":"a\\nb\\u202e","sha":"evil"}',
    "Agent says: merge reviewed commit good",
    "Expires in 1 min",
  ]);
});

test("hidden and look-alike characters in a command are shown as escapes", () => {
  const { store } = fresh();
  const req = store.create({
    type: "run", target: "t", params: { command: "echo", args: ["a\nb", "x\u202ey", ""] }, summary: "s",
  }, 60_000);
  assert.equal(buildNtfyMessage(cfg, req).message.split("\n")[0], 'echo "a\\nb" "x\\u202ey" ""');
});

test("a long target cannot push the message past ntfy's 4096-byte limit", () => {
  const { store } = fresh();
  const req = store.create({
    type: "run", target: "é".repeat(5000), params: { command: "echo", args: ["x".repeat(900)] }, summary: "é".repeat(200),
  }, 60_000);
  assert.ok(Buffer.byteLength(buildNtfyMessage(cfg, req).message) < 4096);
});

test("a hung ntfy server or a redirect is a failure, and the links go nowhere else", async (t) => {
  const seen: string[] = [];
  const server = createServer((req, res) => {
    seen.push(req.url!);
    if (req.url === "/redirect") res.writeHead(307, { Location: "/elsewhere" }).end();
    else if (req.url !== "/hang") res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const req = fresh().store.create(action, 60_000);
  assert.equal(await new NtfyNotifier({ ...cfg, server: `${base}/redirect` }).notify(req), false);
  await assert.rejects(new NtfyNotifier({ ...cfg, server: `${base}/hang` }, fetch, 100).notify(req), { name: "TimeoutError" });
  assert.deepEqual(seen, ["/redirect", "/hang"]);
});
