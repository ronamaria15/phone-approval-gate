import { spawnSync } from "node:child_process";
import type { ApprovalStore } from "./approvals.js";

export type GateOutcome =
  | { ran: true; exitCode: number }
  | { ran: false; exitCode: 2; reason: string };

// The executor. It spends the approval first and runs the command only if the
// spend succeeded. The approval is not refunded if the command then fails
// (ADR 0004): a failed action may have partly happened.
export function runGated(
  store: ApprovalStore,
  opts: { requestId: string; hash: string; command: string; args: string[] },
): GateOutcome {
  const outcome = store.consume(opts.requestId, opts.hash);
  if (outcome.result === "refused") {
    return { ran: false, exitCode: 2, reason: outcome.reason };
  }
  const child = spawnSync(opts.command, opts.args, { stdio: "inherit" });
  return { ran: true, exitCode: child.status ?? 1 };
}
