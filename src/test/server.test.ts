import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { oldLink, pressHeader } from "./phone.js";

// These tests start the built server as its own process, as an agent would.
// Each one passes a small explicit environment, so nothing set on the
// developer's machine reaches the server under test.
const script = fileURLToPath(new URL("../server.js", import.meta.url));
const secret = "s".repeat(32); // the shortest secret the server accepts

async function listen(server: Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return (server.address() as AddressInfo).port;
}

// The test needs the webhook's port before the server starts, so ask the
// system for a free one and release it.
async function freePort(): Promise<number> {
  const probe = createServer();
  const port = await listen(probe);
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

// This server has no phone setups, so no signature can count (ADR 0017). It goes
// in task 4.2.
test("an agent asks over stdio, and nothing sent to the local server can approve", { timeout: 30_000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "server-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const webhookPort = await freePort();
  const client = new Client({ name: "test-agent", version: "0.0.0" });
  t.after(() => client.close());
  const dbPath = join(dir, "approvals.db");
  await client.connect(new StdioClientTransport({
    command: process.execPath,
    args: [script],
    cwd: dir,
    env: { WEBHOOK_SECRET: secret, WEBHOOK_PORT: String(webhookPort), DB_PATH: dbPath, NTFY_TOPIC: "test-only" }, // the topic has no effect
  }));
  const call = async (name: string, args: Record<string, unknown>) => {
    const { content } = await client.callTool({ name, arguments: args });
    return JSON.parse((content as { text: string }[])[0].text);
  };

  const asked = await call("request_approval", {
    type: "run_command",
    target: "local",
    params: { command: "echo", args: ["hi"] },
    summary: "say hi",
  });
  assert.deepEqual([asked.status, asked.notification_sent], ["pending", false]);
  const check = () => call("check_approval", { request_id: asked.request_id, hash: asked.hash });
  assert.deepEqual(await check(), { result: "pending" });

  // Signed with the server's own key: the way ntfy's buttons were, and for a phone.
  const db = new DatabaseSync(dbPath);
  t.after(() => db.close());
  const { expires_at } = db.prepare("SELECT expires_at FROM requests").get() as { expires_at: number };
  const request = { id: asked.request_id, expiresAt: expires_at };
  const press = async (path: string) => (await fetch(`http://127.0.0.1:${webhookPort}${path}`, { method: "POST" })).status;
  assert.equal(await press(oldLink(request)), 403);
  const forPhone = pressHeader(request, "phone1").Authorization.slice("Signed ".length);
  assert.equal(await press(`/decide?${forPhone}`), 409);
  assert.deepEqual(await check(), { result: "pending" });
  assert.deepEqual(db.prepare("SELECT detail_json FROM events WHERE event = 'rejected' ORDER BY seq").all().map((row) => JSON.parse(String(row.detail_json)).reason),
    ["invalid signature", "this phone setup is not active"]);
});

const badSecrets: [string, Record<string, string>][] = [
  ["missing", {}],
  ["empty", { WEBHOOK_SECRET: "" }],
  ["one character too short", { WEBHOOK_SECRET: secret.slice(1) }],
];
for (const [name, env] of badSecrets) {
  test(`the server refuses to start when WEBHOOK_SECRET is ${name}`, () => {
    const dir = mkdtempSync(join(tmpdir(), "server-test-"));
    try {
      const dbPath = join(dir, "approvals.db");
      const out = spawnSync(process.execPath, [script], {
        cwd: dir,
        env: { ...env, WEBHOOK_PORT: "0", DB_PATH: dbPath },
        encoding: "utf8",
        timeout: 5_000, // a server that wrongly starts would otherwise run forever
        killSignal: "SIGKILL",
      });
      assert.equal(out.status, 1);
      assert.match(out.stderr, /WEBHOOK_SECRET must be set/);
      assert.equal(existsSync(dbPath), false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}
