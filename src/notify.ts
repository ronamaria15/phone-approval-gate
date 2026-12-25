import type { ApprovalRequest } from "./approvals.js";
import { commandOf, describeCommand } from "./command.js";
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

// Text the agent wrote, held to one short line so it cannot imitate other lines.
const oneLine = (text: string) => text.replace(/\s+/g, " ").trim().slice(0, 200);

// Builds the ntfy JSON publish body, including Approve and Deny action buttons.
export function buildNtfyMessage(cfg: NtfyConfig, request: ApprovalRequest) {
  const minutesLeft = Math.max(1, Math.round((request.expiresAt - request.createdAt) / 60_000));
  const { action } = request;
  const command = commandOf(action.params);
  // When there is a command, the owner sees what will run before what the agent says about it.
  const lines = command
    ? [describeCommand(command), `Agent says: ${oneLine(action.summary)}`, `Target: ${oneLine(action.target)}`]
    : [oneLine(action.summary), oneLine(action.target)];
  return {
    topic: cfg.topic,
    title: command ? "Run this command?" : `Approve? ${oneLine(action.type)}`,
    message: [...lines, `Expires in ${minutesLeft} min`].join("\n"),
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
    const res = await this.fetchImpl(this.cfg.server, {
      method: "POST",
      headers,
      body: JSON.stringify(buildNtfyMessage(this.cfg, request)),
      redirect: "manual", // the message holds working Approve links, so it goes nowhere else
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    return res.ok;
  }
}
