import type { Action } from "./approvals.js";

// How an action is shown to the owner. The phone and requireShowable both read
// from here, so what is measured is what is shown.

// Together these keep the whole action short enough to read on a phone (ADR 0006
// and ADR 0017). The first counts characters as shown. The second counts them as
// written, and each can take six when shown.
const MAX_SHOWN_LENGTH = 1000;
export const MAX_SUMMARY_LENGTH = 200;

// As JSON, with every character outside printable ASCII escaped, so nothing can
// hide on the phone screen.
export function visible(value: unknown): string {
  return JSON.stringify(value).replace(/[^\x20-\x7e]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

// Everything in an action except the summary: each field in full, one per line.
export const describeAction = ({ type, target, params }: Action) =>
  `Type: ${visible(type)}\nTarget: ${visible(target)}\nParams: ${visible(params)}`;

// The agent's own words, labelled so they cannot pass for a fact.
export const describeSummary = ({ summary }: Action) => `Agent says: ${visible(summary)}`;

// Throws unless the phone can show the whole action. An approval covers only
// what the owner saw (ADR 0006).
export function requireShowable(action: Action): void {
  if (describeAction(action).length > MAX_SHOWN_LENGTH) {
    throw new Error("type, target, and params are too long to show in full on the phone");
  }
  if (action.summary.length > MAX_SUMMARY_LENGTH) throw new Error("summary is too long to show in full on the phone");
}
