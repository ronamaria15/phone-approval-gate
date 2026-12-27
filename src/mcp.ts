import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { LimitReached, type ApprovalStore } from "./approvals.js";
import { MAX_SUMMARY_LENGTH } from "./command.js";
import { MERGE_TYPE, type MergeFacts, type Merger } from "./merge.js";
import type { Notifier } from "./notify.js";
import { NotMerged } from "./github.js";

const DEFAULT_TTL_MINUTES = 30;

// Told to the agent only by a gate that can merge.
const ASK_TO_MERGE = ` To merge a pull request, use the type ${MERGE_TYPE}, a target like owner/repo#14, and the params {"commit": "<the full id of its newest commit>"}. The gate merges it by itself as soon as the owner approves. Never merge it yourself.`;
const CHECK_A_MERGE = " For a merge that the gate does by itself, approved comes with merge: merged, running (check again), not_merged and why, or unknown. Do not merge it yourself, whatever it says.";

// What an agent can do: ask, and check. The local server offers this over
// stdio and the Worker over HTTPS, so both follow the same rules.
export function createMcpServer(store: ApprovalStore, notifier: Notifier | null, log: (msg: string) => void, merger: Merger | null = null): McpServer {
  const server = new McpServer({ name: "phone-agent-gate", version: "0.2.0" });

  server.registerTool(
    "request_approval",
    {
      description:
        "Ask the human owner to approve a specific action before it runs. Returns a request_id and the action's hash. Nothing runs until check_approval returns approved for that hash. Pass the same idempotency_key when retrying the same attempt, so the owner is not asked twice. If there is a notification_error, tell the owner what it says: the alert may not have reached their phone." + (merger ? ASK_TO_MERGE : ""),
      inputSchema: {
        type: z.string().describe("Action type, e.g. merge_pr"),
        target: z.string().describe("What the action applies to, e.g. owner/repo#14"),
        params: z.record(z.string(), z.unknown()).describe('Exact parameters the executor will use. To run a command: {"command": "npm", "args": ["publish"]}. The executor runs exactly this, without a shell; actions without a command cannot be run by it.'),
        summary: z.string().max(MAX_SUMMARY_LENGTH).describe("One line the owner reads on their phone"),
        ttl_minutes: z.number().int().min(1).max(24 * 60).optional().describe("How long the approval stays valid"),
        idempotency_key: z.string().min(8).max(128).optional().describe("Stable key for one logical attempt, e.g. a UUID kept across retries"),
      },
    },
    async ({ type, target, params, summary, ttl_minutes, idempotency_key }) => {
      const action = { type, target, params, summary };
      const ttlMs = (ttl_minutes ?? DEFAULT_TTL_MINUTES) * 60_000;
      const refuse = (reason: string, text: string) => {
        store.countRefusal("mcp", reason);
        return { isError: true, content: [{ type: "text" as const, text }] };
      };
      // GitHub is asked before the owner is, but not for a request that is over
      // the limit anyway: GitHub limits the App's calls too. A retry brings no
      // new question, so it needs no new answer either.
      let facts: MergeFacts | undefined;
      if (merger && type === MERGE_TYPE && !(idempotency_key && store.hasKey(idempotency_key))) {
        try {
          store.requireRoom();
          facts = await merger.check(action);
        } catch (err) {
          if (err instanceof LimitReached) return refuse(err.reason, err.message);
          const reason = err instanceof NotMerged ? err.message : "the gate had an error";
          log(`did not ask for a merge: ${reason}`);
          return refuse("merge_not_possible", `The owner was not asked: ${reason}`);
        }
      }
      let request;
      let reused = false;
      try {
        if (idempotency_key) {
          ({ request, reused } = store.createWithKey(action, ttlMs, idempotency_key, facts));
        } else {
          request = store.create(action, ttlMs, null, facts);
        }
      } catch (err) {
        return refuse(err instanceof LimitReached ? err.reason : "not_created", (err as Error).message);
      }

      // "notification_sent" is true only when this call sent a push. A reused
      // request was already notified by an earlier call.
      let notificationSent = false;
      let notificationError: string | undefined;
      let setup: string | undefined;
      if (!reused && notifier) {
        try {
          ({ setup, error: notificationError } = await notifier.notify(request) ?? {});
        } catch (err) {
          // Only the kind of error: its message could hold the ntfy token.
          notificationError = (err as Error).name;
        }
        notificationSent = notificationError === undefined;
        if (!notificationSent) log(`notification failed for ${request.id}: ${notificationError}`);
        store.logEvent(request.id, null, "notified", { ok: notificationSent, reason: notificationError, setup });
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
              notification_error: notificationError,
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
        "Check whether a request was approved. Pass the hash from request_approval; a mismatch means the action changed and must be re-approved. rate_limited means you check too often: wait, and do not run the action." + (merger ? CHECK_A_MERGE : ""),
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

  return server;
}
