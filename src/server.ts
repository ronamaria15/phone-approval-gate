import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { ApprovalStore } from "./approvals.js";
import { openDatabase, sqliteFile } from "./db.js";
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
const DEFAULT_TTL_MINUTES = 30;

const server = new McpServer({ name: "phone-agent-gate", version: "0.2.0" });

server.registerTool(
  "request_approval",
  {
    description:
      "Ask the human owner to approve a specific action before it runs. Returns a request_id and the action's hash. Nothing runs until check_approval returns approved for that hash. Pass the same idempotency_key when retrying the same attempt, so the owner is not asked twice.",
    inputSchema: {
      type: z.string().describe("Action type, e.g. merge_pr"),
      target: z.string().describe("What the action applies to, e.g. owner/repo#14"),
      params: z.record(z.string(), z.unknown()).describe('Exact parameters the executor will use. To run a command: {"command": "npm", "args": ["publish"]}. The executor runs exactly this, without a shell; actions without a command cannot be run by it.'),
      summary: z.string().max(200).describe("One line the owner reads on their phone"),
      ttl_minutes: z.number().int().min(1).max(24 * 60).optional().describe("How long the approval stays valid"),
      idempotency_key: z.string().min(8).max(128).optional().describe("Stable key for one logical attempt, e.g. a UUID kept across retries"),
    },
  },
  async ({ type, target, params, summary, ttl_minutes, idempotency_key }) => {
    const action = { type, target, params, summary };
    const ttlMs = (ttl_minutes ?? DEFAULT_TTL_MINUTES) * 60_000;
    let request;
    let reused = false;
    try {
      if (idempotency_key) {
        ({ request, reused } = store.createWithKey(action, ttlMs, idempotency_key));
      } else {
        request = store.create(action, ttlMs);
      }
    } catch (err) {
      return {
        isError: true,
        content: [{ type: "text", text: (err as Error).message }],
      };
    }

    // "notification_sent" is true only when this call sent a push. A reused
    // request was already notified by an earlier call.
    let notificationSent = false;
    if (!reused && notifier) {
      try {
        notificationSent = await notifier.notify(request);
      } catch (err) {
        log(`notification failed for ${request.id}: ${(err as Error).message}`);
      }
      store.logEvent(request.id, null, "notified", { ok: notificationSent });
    }
    log(`${reused ? "reused" : "requested"} ${request.id} (${type} ${target})`);

    return {
      content: [
        {
          type: "text",
          text: JSON.stringify({
            request_id: request.id,
            hash: request.hash,
            status: store.effectiveStatus(request),
            reused,
            notification_sent: notificationSent,
          }),
        },
      ],
    };
  },
);

server.registerTool(
  "check_approval",
  {
    description:
      "Check whether a request was approved. Pass the hash from request_approval; a mismatch means the action changed and must be re-approved.",
    inputSchema: {
      request_id: z.string(),
      hash: z.string(),
    },
  },
  async ({ request_id, hash }) => {
    const outcome = store.check(request_id, hash);
    return { content: [{ type: "text", text: JSON.stringify(outcome) }] };
  },
);

// The phone's button presses arrive here. Runs alongside the MCP stdio server.
const port = Number(env.WEBHOOK_PORT ?? 8787);
createWebhookServer(store, secret, ownerId).listen(port, "127.0.0.1", () => {
  log(`webhook listening on 127.0.0.1:${port}`);
});

const transport = new StdioServerTransport();
await server.connect(transport);
log("ready on stdio");
