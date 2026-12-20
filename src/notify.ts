import type { ApprovalRequest } from "./approvals.js";
import { signDecision } from "./sign.js";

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
  return {
    topic: cfg.topic,
    title: `Approve? ${request.action.type}`,
    message: `${request.action.summary}\n${request.action.target}\nExpires in ${minutesLeft} min`,
    priority: 4,
    tags: ["lock"],
    actions: [
      { action: "http", label: "Approve", url: decisionUrl(cfg, request, "approved"), method: "POST", clear: true },
      { action: "http", label: "Deny", url: decisionUrl(cfg, request, "denied"), method: "POST", clear: true },
    ],
  };
}

export class NtfyNotifier implements Notifier {
  constructor(private cfg: NtfyConfig, private fetchImpl: typeof fetch = fetch) {}

  async notify(request: ApprovalRequest): Promise<boolean> {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (this.cfg.token) headers.Authorization = `Bearer ${this.cfg.token}`;
    const res = await this.fetchImpl(this.cfg.server, {
      method: "POST",
      headers,
      body: JSON.stringify(buildNtfyMessage(this.cfg, request)),
    });
    return res.ok;
  }
}
