import type { Action } from "./approvals.js";

// The one place that decides what counts as a runnable command, and how it is
// shown to the owner. The executor and the phone both read from here, so what
// was approved is what runs (ADR 0004).
export interface Command {
  command: string;
  args: string[];
}

// Keeps the whole action visible in one ntfy message (limit 4096 bytes).
const MAX_SHOWN_LENGTH = 1000;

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
function visible(value: unknown): string {
  return JSON.stringify(value).replace(/[^\x20-\x7e]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

// Plain words stay as they are. Anything else is quoted.
const show = (word: string) => /^[A-Za-z0-9_@%+=:,./-]+$/.test(word) ? word : visible(word);

export function describeCommand({ command, args }: Command): string {
  return [command, ...args].map(show).join(" ");
}

// What the owner must see in full to know what they approve: the command, or
// everything an executor could act on when there is none.
export function describeAction({ type, target, params }: Action): string {
  const command = commandOf(params);
  return command
    ? describeCommand(command)
    : `Type: ${visible(type)}\nTarget: ${visible(target)}\nParams: ${visible(params)}`;
}

// Throws unless the phone can show the whole action. An approval covers only
// what the owner saw (ADR 0006).
export function requireShowable(action: Action): void {
  const command = commandOf(action.params); // throws if malformed
  if (command && Object.keys(action.params).length > 2) {
    throw new Error("an action with a command can have only command and args in its params, because the phone shows nothing else");
  }
  if (describeAction(action).length > MAX_SHOWN_LENGTH) {
    throw new Error(command
      ? "command is too long to show in full on the phone; put it in a script"
      : "type, target, and params are too long to show in full on the phone");
  }
}
