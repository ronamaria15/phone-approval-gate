import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { ApprovalStore } from "./approvals.js";
import { openDatabase, sqliteFile } from "./db.js";
import { createMcpServer } from "./mcp.js";
import { NtfyNotifier, type Notifier, type NtfyConfig } from "./notify.js";
import { isValidSecret } from "./sign.js";
import { createWebhookServer } from "./webhook.js";

// IMPORTANT: over stdio, stdout is the MCP protocol channel.
// Never console.log here; write diagnostics to stderr.
const log = (msg: string) => console.error(`[phone-agent-gate] ${msg}`);

// Configuration comes from environment variables, never from source code.
const env = process.env;
const secret = env.WEBHOOK_SECRET;
if (!isValidSecret(secret)) {
  log("WEBHOOK_SECRET must be set and at least 32 characters. Refusing to start.");
  process.exit(1);
}

let notifier: Notifier | null = null;
if (env.NTFY_TOPIC) {
  const cfg: NtfyConfig = {
    server: env.NTFY_SERVER ?? "https://ntfy.sh",
    topic: env.NTFY_TOPIC,
    token: env.NTFY_TOKEN,
    publicBaseUrl: env.PUBLIC_BASE_URL ?? "",
    secret,
  };
  if (!cfg.publicBaseUrl) {
    log("PUBLIC_BASE_URL is required so the phone can reach the webhook. Refusing to start with notifications on.");
    process.exit(1);
  }
  notifier = new NtfyNotifier(cfg);
} else {
  log("NTFY_TOPIC not set: approvals will be created but no phone notification is sent.");
}

// The owner is the only approver for now (ADR 0003). Their id is recorded on
// every decision made through the phone buttons.
const ownerId = env.OWNER_ID ?? "owner";
const db = openDatabase(env.DB_PATH ?? "./approvals.db", ownerId, env.OWNER_NAME ?? "Owner");
const store = new ApprovalStore(sqliteFile(db));

// The phone's button presses arrive here. Runs alongside the MCP stdio server.
const port = Number(env.WEBHOOK_PORT ?? 8787);
createWebhookServer(store, secret, ownerId).listen(port, "127.0.0.1", () => {
  log(`webhook listening on 127.0.0.1:${port}`);
});

const transport = new StdioServerTransport();
await createMcpServer(store, notifier, log).connect(transport);
log("ready on stdio");
