import { z } from "zod";
import { hashAction } from "./approvals.js";
import { commandOf } from "./command.js";
import { httpsOrigin, isValidCredential } from "./config.js";
import { runCommand, type GateOutcome } from "./gate-exec.js";
import { withTimeLimit } from "./time-limit.js";

// The only two answers that mean something. Anything else is unclear.
const Consumed = z.object({
  result: z.literal("consumed"),
  action: z.object({ type: z.string(), target: z.string(), params: z.record(z.string(), z.unknown()), summary: z.string() }),
});
const Refused = z.object({
  result: z.literal("refused"),
  reason: z.enum(["not_found", "hash_mismatch", "not_approved", "already_consumed", "expired", "no_command", "wrong_executor", "bad_request"]),
});

// The executor. It spends the approval over HTTPS and runs only the action in
// that same answer, never one that its caller names. It never tries twice: if an
// answer is lost, the approval may be used up, and the owner is asked again. Nor
// is an approval given back if the command fails, because a failed action may
// have partly happened (ADR 0004).
export async function runRemotely(opts: {
  gateUrl: string | undefined;
  credential: string | undefined;
  requestId: string;
  hash: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}): Promise<GateOutcome> {
  const { credential, requestId, hash, fetchImpl = fetch, timeoutMs = 15_000 } = opts;
  const origin = httpsOrigin("GATE_URL", opts.gateUrl);
  if (!isValidCredential(credential)) throw new Error("SPEND_CREDENTIAL must be set, with at least 32 characters and no spaces");
  const no = (reason: string): GateOutcome => ({ ran: false, exitCode: 2, reason });

  let status: number;
  let text: string;
  try {
    // The limit covers reading the whole answer, not only its start.
    ({ status, text } = await withTimeLimit(timeoutMs, async (signal) => {
      const res = await fetchImpl(`${origin}/spend`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${credential}`,
          "Content-Type": "application/json",
          // Cloudflare can block a client that sends only its library's name.
          "User-Agent": "phone-agent-gate-executor/1.0",
        },
        body: JSON.stringify({ request_id: requestId, hash, command_only: true }),
        redirect: "error", // never carry the credential to another address
        signal,
      });
      return { status: res.status, text: await res.text() };
    }));
  } catch {
    return no("gate_unreachable");
  }

  if (status === 401) return no("credential_refused");
  if (status === 429) return no("rate_limited");
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return no("unclear_answer");
  }
  if (status === 409 || status === 400) {
    const refusal = Refused.safeParse(body);
    return no(refusal.success ? refusal.data.reason : "unclear_answer");
  }
  const spent = Consumed.safeParse(body);
  // The hash is what the owner approved, so the action must match it.
  if (status !== 200 || !spent.success || hashAction(spent.data.action) !== hash) return no("unclear_answer");
  // The gate refuses an action with no command first. This is the second check.
  const command = commandOf(spent.data.action.params);
  return command ? { ran: true, exitCode: runCommand(command) } : no("no_command");
}
