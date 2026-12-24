import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

// These tests start the built server as its own process, as an agent would.
// Each one passes a small explicit environment, so a real topic or token set
// on the developer's machine never reaches the server under test.
const script = fileURLToPath(new URL("../server.js", import.meta.url));
const secret = "s".repeat(32); // the shortest secret the server accepts

async function listen(server: Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return (server.address() as AddressInfo).port;
}

// The button links need the webhook's port before the server starts, so ask
// the system for a free one and release it.
async function freePort(): Promise<number> {
  const probe = createServer();
  const port = await listen(probe);
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

test("an agent asks over stdio, and only a signed button press approves", { timeout: 30_000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "server-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  // Stands in for ntfy. It keeps the button links, which only the phone gets.
  const links: Record<string, string> = {};
  const ntfy = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    for (const { label, url } of JSON.parse(body).actions) links[label] = url;
    res.end();
  });
  const ntfyPort = await listen(ntfy);
  t.after(() => { ntfy.close(); });

  const webhookPort = await freePort();
  const client = new Client({ name: "test-agent", version: "0.0.0" });
  t.after(() => client.close());
  await client.connect(new StdioClientTransport({
    command: process.execPath,
    args: [script],
    cwd: dir,
    env: {
      WEBHOOK_SECRET: secret,
      WEBHOOK_PORT: String(webhookPort),
      PUBLIC_BASE_URL: `http://127.0.0.1:${webhookPort}`,
      NTFY_SERVER: `http://127.0.0.1:${ntfyPort}`,
      NTFY_TOPIC: "test-only",
      DB_PATH: join(dir, "approvals.db"),
    },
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
  assert.equal(asked.status, "pending");
  assert.equal(asked.notification_sent, true);
  const check = () => call("check_approval", { request_id: asked.request_id, hash: asked.hash });
  assert.deepEqual(await check(), { result: "pending" });

  // The attack: turn the signed Deny link into an approval.
  const forged = new URL(links.Deny);
  forged.searchParams.set("decision", "approved");
  assert.equal((await fetch(forged, { method: "POST" })).status, 403);
  assert.deepEqual(await check(), { result: "pending" });

  assert.equal((await fetch(links.Approve, { method: "POST" })).status, 200);
  assert.deepEqual(await check(), { result: "approved" });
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
