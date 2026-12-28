import type { Action } from "./approvals.js";

// The one place that decides what counts as a runnable command, and how it is
// shown to the owner. The executor and the phone both read from here, so what
// was approved is what runs (ADR 0004).
export interface Command {
  command: string;
  args: string[];
}

// Together these keep the whole action short enough to read on a phone (ADR 0006
// and ADR 0017). The first counts characters as shown. The second counts them as
// written, and each can take six when shown.
const MAX_SHOWN_LENGTH = 1000;
export const MAX_SUMMARY_LENGTH = 200;

const isText = (value: unknown): value is string => typeof value === "string" && !value.includes("\0");

// Null means the action has no command, so the executor cannot run it.
// A half-formed command is an error, not something to guess at.
export function commandOf(params: Record<string, unknown>): Command | null {
  if (params.command === undefined && params.args === undefined) return null;
  const { command, args } = params;
  if (!isText(command) || command === "" || !Array.isArray(args) || !args.every(isText)) {
    throw new Error("params.command must be a non-empty string and params.args a list of strings");
  }
  return { command, args };
}

// As JSON, with every character outside printable ASCII escaped, so nothing can
// hide on the phone screen.
export function visible(value: unknown): string {
  return JSON.stringify(value).replace(/[^\x20-\x7e]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

// Plain words stay as they are. Anything else is quoted.
const show = (word: string) => /^[A-Za-z0-9_@%+=:,./-]+$/.test(word) ? word : visible(word);

export function describeCommand({ command, args }: Command): string {
  return [command, ...args].map(show).join(" ");
}

// Everything an executor receives, except the summary: each field in full, one
// per line. The phone shows this text and requireShowable measures it, so the
// two cannot differ.
export function describeAction({ type, target, params }: Action): string {
  const command = commandOf(params);
  const lines = [`Type: ${visible(type)}`, `Target: ${visible(target)}`];
  return (command ? [describeCommand(command), ...lines] : [...lines, `Params: ${visible(params)}`]).join("\n");
}

// The agent's own words, labelled so they cannot pass for a fact.
export const describeSummary = ({ summary }: Action) => `Agent says: ${visible(summary)}`;

// Throws unless the phone can show the whole action. An approval covers only
// what the owner saw (ADR 0006).
export function requireShowable(action: Action): void {
  const command = commandOf(action.params); // throws if malformed
  if (command && Object.keys(action.params).length > 2) {
    throw new Error("an action with a command can have only command and args in its params, because the phone shows nothing else");
  }
  if (describeAction(action).length > MAX_SHOWN_LENGTH) {
    throw new Error(command
      ? "command, type, and target are too long to show in full on the phone; a long command can go in a script"
      : "type, target, and params are too long to show in full on the phone");
  }
  if (action.summary.length > MAX_SUMMARY_LENGTH) throw new Error("summary is too long to show in full on the phone");
}
