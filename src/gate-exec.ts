import { spawnSync } from "node:child_process";
import type { Command } from "./command.js";

export type GateOutcome =
  | { ran: true; exitCode: number }
  | { ran: false; exitCode: 2; reason: string };

// Runs an approved command and returns its exit code. The command does not get
// the credential that spends approvals.
export function runCommand({ command, args }: Command): number {
  const { SPEND_CREDENTIAL: _, ...env } = process.env;
  return spawnSync(command, args, { stdio: "inherit", env }).status ?? 1;
}
