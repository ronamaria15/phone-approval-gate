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
  notify(request: ApprovalRequest): Promise<boolean>;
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

  async notify(request: ApprovalRequest): Promise<boolean> {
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
      return res.ok;
    });
  }
}
