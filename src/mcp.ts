import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { LimitReached, type ApprovalStore } from "./approvals.js";
import type { Notifier } from "./chrome-notify.js";
import { MAX_SUMMARY_LENGTH } from "./describe.js";
import { ASK_AGAIN, MERGE_TYPE, type MergeFacts, type Merger } from "./merge.js";
import { NotMerged } from "./github.js";

const DEFAULT_TTL_MINUTES = 30;

const ELSE = "For anything else, ask the owner in the chat, with the exact action, and end your turn. No answer means no.";
const ONLY_MERGES = `this gate only merges pull requests, with the type ${MERGE_TYPE}.`;

// What an agent can do: ask, and check.
export function createMcpServer(store: ApprovalStore, notifier: Notifier, log: (msg: string) => void, merger: Merger): McpServer {
  const server = new McpServer({ name: "phone-agent-gate", version: "0.2.0" });

  server.registerTool(
    "request_approval",
    {
      description:
        `Ask the owner to approve the merge of a pull request on their phone. This gate only merges. ${ELSE} The gate merges by itself as soon as the owner approves, so never merge it yourself. After asking, tell the owner in one short message what to approve, and end your turn: do not sleep, schedule a check, or keep checking. Pass the same idempotency_key when retrying the same attempt, so the owner is not asked twice. If there is a notification_error, tell the owner what it says: the alert may not have reached their phone.`,
      inputSchema: {
        type: z.string().describe(`Always ${MERGE_TYPE}`),
        target: z.string().describe("The pull request, like owner/repo#14"),
        params: z.record(z.string(), z.unknown()).describe('Exactly {"commit": "<the full id of its newest commit>"}'),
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
      const notAsked = (reason: string, why: string) => refuse(reason, `The owner was not asked: ${why}`);
      // A retry brings no new question. But the request that it names can be from
      // before the gate only merged, and then nobody can approve it.
      const earlier = idempotency_key && store.idOf(idempotency_key);
      if (type !== MERGE_TYPE || (earlier && !store.mergeFacts(earlier))) {
        if (earlier) store.noteRefusal(earlier, "refused", "not_a_merge");
        return notAsked("not_a_merge", [ONLY_MERGES, ...(type === MERGE_TYPE ? [ASK_AGAIN] : []), ELSE].join(" "));
      }
      // GitHub is asked before the owner is, but not for a request that is over
      // the limit anyway: GitHub limits the App's calls too.
      let facts: MergeFacts | undefined;
      try {
        merger.requireOn();
        if (!earlier) {
          store.requireRoom();
          facts = await merger.check(action);
        }
      } catch (err) {
        if (err instanceof LimitReached) return refuse(err.reason, err.message);
        const reason = err instanceof NotMerged ? err.message : "the gate had an error";
        log(`did not ask for a merge: ${reason}`);
        // A refusal of a real request always names it (ADR 0007).
        if (earlier) store.noteRefusal(earlier, "refused", "merge_not_possible");
        return notAsked("merge_not_possible", reason);
      }
      let request;
      let reused = false;
      try {
        if (idempotency_key) {
          ({ request, reused } = store.createWithKey(action, ttlMs, idempotency_key, facts));
        } else {
          request = store.create(action, ttlMs, facts!);
        }
      } catch (err) {
        return refuse(err instanceof LimitReached ? err.reason : "not_created", (err as Error).message);
      }

      // "notification_sent" is true only when this call sent a push. A reused
      // request was already notified by an earlier call.
      let notificationSent = false;
      let notificationError: string | undefined;
      let setup: string | undefined;
      if (!reused) {
        try {
          ({ setup, error: notificationError } = await notifier.notify(request));
        } catch (err) {
          // Only the kind of error: its message could hold a secret.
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
        "See how a request ended. Call this once, and only when the owner writes again or something else wakes you, such as an event on the pull request. If it is still pending or running, say so and end your turn. Pass the hash from request_approval; a mismatch means the action changed and must be approved again. approved comes with merge: merged, running, not_merged and why, or unknown. Anything but merged means that you do not start work that needs the merge. Do not merge it yourself, whatever it says. rate_limited means that you check too often.",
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
