import { spawnSync } from "node:child_process";
import type { ApprovalStore } from "./approvals.js";
import { commandOf, type Command } from "./command.js";

export type GateOutcome =
  | { ran: true; exitCode: number }
  | { ran: false; exitCode: 2; reason: string };

// Runs an approved command and returns its exit code. The command does not get
// the credential that spends approvals.
export function runCommand({ command, args }: Command): number {
  const { SPEND_CREDENTIAL: _, ...env } = process.env;
  return spawnSync(command, args, { stdio: "inherit", env }).status ?? 1;
}

// The executor. The command comes from the approved request, never from the
// caller, so an approval cannot be used to run something else. It spends the approval first and runs the command only if the
// spend succeeded. The approval is not refunded if the command then fails
// (ADR 0004): a failed action may have partly happened.
export function runGated(
  store: ApprovalStore,
  opts: { requestId: string; hash: string },
): GateOutcome {
  const request = store.get(opts.requestId);
  const command = request ? commandOf(request.action.params) : null;
  if (request && !command) {
    store.logEvent(request.id, null, "refused", { reason: "no_command" });
    return { ran: false, exitCode: 2, reason: "no_command" };
  }
  const outcome = store.consume(opts.requestId, opts.hash);
  if (outcome.result === "refused") {
    return { ran: false, exitCode: 2, reason: outcome.reason };
  }
  return { ran: true, exitCode: runCommand(command!) };
}
