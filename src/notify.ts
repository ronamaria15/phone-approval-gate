import type { ApprovalRequest } from "./approvals.js";
import { commandOf, describeAction, describeSummary } from "./command.js";
import { signDecision } from "./sign.js";
import { withTimeLimit } from "./time-limit.js";

export interface NtfyConfig {
  server: string;          // e.g. https://ntfy.sh
  topic: string;           // unguessable topic name
  token?: string;          // optional access token for private ntfy servers
  publicBaseUrl: string;   // where the phone reaches the webhook, e.g. a tunnel URL
  secret: string;          // HMAC key for signing button links
}

export interface Notifier {
  // Resolves without an error only if the push was accepted. `setup` is the
  // phone setup it was for. If this throws, callers show and log just the
  // error's name, because its message could hold a secret.
  notify(request: ApprovalRequest): Promise<{ setup?: string; error?: string } | void>;
}

// Says why ntfy refused, for example "ntfy answered 429, code 42908". Uses only
// the numbers: ntfy's own text could repeat the topic.
async function refusal(res: Response): Promise<Error> {
  const body = await res.json().catch(() => null) as { code?: unknown } | null;
  const reason = `ntfy answered ${res.status}${Number.isInteger(body?.code) ? `, code ${body!.code}` : ""}`;
  const err = new Error(reason);
  err.name = reason;
  return err;
}

export function decisionUrl(cfg: NtfyConfig, request: ApprovalRequest, decision: "approved" | "denied"): string {
  const expires = request.expiresAt;
  const sig = signDecision(cfg.secret, request.id, decision, expires);
  const params = new URLSearchParams({ request: request.id, decision, expires: String(expires), sig });
  return `${cfg.publicBaseUrl}/decide?${params.toString()}`;
}

// Builds the ntfy JSON publish body, including Approve and Deny action buttons.
export function buildNtfyMessage(cfg: NtfyConfig, request: ApprovalRequest) {
  const minutesLeft = Math.max(1, Math.round((request.expiresAt - request.createdAt) / 60_000));
  const { action } = request;
  return {
    topic: cfg.topic,
    title: commandOf(action.params) ? "Run this command?" : "Approve this action?",
    // The owner sees what will be done before what the agent says about it.
    message: [describeAction(action), describeSummary(action), `Expires in ${minutesLeft} min`].join("\n"),
    priority: 4,
    tags: ["lock"],
    actions: [
      { action: "http", label: "Approve", url: decisionUrl(cfg, request, "approved"), method: "POST", clear: true },
      { action: "http", label: "Deny", url: decisionUrl(cfg, request, "denied"), method: "POST", clear: true },
    ],
  };
}

export class NtfyNotifier implements Notifier {
  constructor(
    private cfg: NtfyConfig,
    private fetchImpl: typeof fetch = (url, init) => fetch(url, init), // Workers refuse fetch called as a method
    private timeoutMs = 10_000,
  ) {}

  async notify(request: ApprovalRequest): Promise<void> {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (this.cfg.token) headers.Authorization = `Bearer ${this.cfg.token}`;
    return withTimeLimit(this.timeoutMs, async (signal) => {
      const res = await this.fetchImpl(this.cfg.server, {
        method: "POST",
        headers,
        body: JSON.stringify(buildNtfyMessage(this.cfg, request)),
        redirect: "manual", // the message holds working Approve links, so it goes nowhere else
        signal,
      });
      if (!res.ok) throw await refusal(res);
    });
  }
}
