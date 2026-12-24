import { test } from "node:test";
import assert from "node:assert/strict";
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
    "Target: local",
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
