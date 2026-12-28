import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { ApprovalStore } from "./approvals.js";
import { openDatabase, sqliteFile } from "./db.js";
import { createMcpServer } from "./mcp.js";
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

// Only the Worker can alert a phone and take its answer (ADR 0017).
log("this local server sends no alerts, and nothing can be approved through it.");

// The owner is the only approver for now (ADR 0003). Their id is recorded on
// every decision.
const ownerId = env.OWNER_ID ?? "owner";
const db = openDatabase(env.DB_PATH ?? "./approvals.db", ownerId, env.OWNER_NAME ?? "Owner");
const store = new ApprovalStore(sqliteFile(db));

// Decisions arrive here, and are refused and logged. Runs alongside the MCP
// stdio server.
const port = Number(env.WEBHOOK_PORT ?? 8787);
createWebhookServer(store, secret, ownerId).listen(port, "127.0.0.1", () => {
  log(`webhook listening on 127.0.0.1:${port}`);
});

const transport = new StdioServerTransport();
await createMcpServer(store, null, log).connect(transport);
log("ready on stdio");
