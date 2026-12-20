import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { ApprovalStore } from "./approvals.js";

// IMPORTANT: over stdio, stdout is the MCP protocol channel.
// Never console.log here; write diagnostics to stderr.
const log = (msg: string) => console.error(`[phone-agent-gate] ${msg}`);

const store = new ApprovalStore();
const DEFAULT_TTL_MS = 30 * 60 * 1000;

const server = new McpServer({ name: "phone-agent-gate", version: "0.1.0" });

server.registerTool(
  "request_approval",
  {
    description:
      "Ask the human owner to approve a specific action before it runs. Returns a request_id and the action's hash. Nothing runs until check_approval returns approved for that hash.",
    inputSchema: {
      type: z.string().describe("Action type, e.g. merge_pr"),
      target: z.string().describe("What the action applies to, e.g. owner/repo#14"),
      params: z.record(z.string(), z.unknown()).describe("Exact parameters the executor will use"),
      summary: z.string().max(200).describe("One line the owner reads on their phone"),
      ttl_minutes: z.number().int().min(1).max(24 * 60).optional().describe("How long the approval stays valid"),
    },
  },
  async ({ type, target, params, summary, ttl_minutes }) => {
    const req = store.create(
      { type, target, params, summary },
      (ttl_minutes ?? DEFAULT_TTL_MS / 60_000) * 60_000,
    );
    log(`requested ${req.id} (${type} ${target})`);
    return {
      content: [{ type: "text", text: JSON.stringify({ request_id: req.id, hash: req.hash, status: "pending" }) }],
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

const transport = new StdioServerTransport();
await server.connect(transport);
log("ready on stdio");

