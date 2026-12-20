import { test } from "node:test";
import assert from "node:assert/strict";
import { ApprovalStore, type Action } from "../approvals.js";
import { buildNtfyMessage, NtfyNotifier, type NtfyConfig } from "../notify.js";

const cfg: NtfyConfig = {
  server: "https://ntfy.example",
  topic: "topic-xyz",
  publicBaseUrl: "https://gate.example",
  secret: "n".repeat(32),
};
const action: Action = { type: "merge_pr", target: "o/r#14", params: {}, summary: "Merge PR #14" };

test("message contains Approve and Deny buttons that POST signed links", () => {
  const store = new ApprovalStore();
  const req = store.create(action, 30 * 60_000);
  const msg = buildNtfyMessage(cfg, req);
  assert.equal(msg.topic, "topic-xyz");
  assert.equal(msg.actions.length, 2);
  assert.deepEqual(msg.actions.map((a) => a.label), ["Approve", "Deny"]);
  for (const a of msg.actions) {
    assert.equal(a.method, "POST");
    assert.match(a.url, /^https:\/\/gate\.example\/decide\?/);
    assert.match(a.url, /sig=[0-9a-f]{64}/);
  }
});

test("notifier posts JSON to the ntfy server and reports success", async () => {
  const store = new ApprovalStore();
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
