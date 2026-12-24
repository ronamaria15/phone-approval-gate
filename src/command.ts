// The one place that decides what counts as a runnable command, and how it is
// shown to the owner. The executor and the phone both read from here, so what
// was approved is what runs (ADR 0004).
export interface Command {
  command: string;
  args: string[];
}

// Keeps the whole command visible in one ntfy message (limit 4096 bytes).
export const MAX_COMMAND_LENGTH = 1000;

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

// Plain words stay as they are. Anything else is quoted, with every character
// outside printable ASCII escaped, so nothing can hide on the phone screen.
function show(word: string): string {
  if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(word)) return word;
  return JSON.stringify(word).replace(/[^\x20-\x7e]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

export function describeCommand({ command, args }: Command): string {
  return [command, ...args].map(show).join(" ");
}
