import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { ApprovalStore } from "./approvals.js";
import { verifyDecision } from "./sign.js";

export interface DecisionResult {
  status: number;
  message: string;
}

// Pure handler: takes the query parameters from a button link and applies the
// decision only if the signature checks out and the request is still pending.
export function handleDecision(
  store: ApprovalStore,
  secret: string,
  params: URLSearchParams,
): DecisionResult {
  const requestId = params.get("request") ?? "";
  const decision = params.get("decision") ?? "";
  const expires = Number(params.get("expires"));
  const sig = params.get("sig") ?? "";

  if (decision !== "approved" && decision !== "denied") {
    return { status: 400, message: "unknown decision" };
  }
  if (!Number.isFinite(expires) || !verifyDecision(secret, requestId, decision, expires, sig)) {
    return { status: 403, message: "invalid signature" };
  }
  const req = store.get(requestId);
  if (!req) return { status: 404, message: "unknown request" };
  if (store.effectiveStatus(req) !== "pending") {
    return { status: 409, message: `already ${store.effectiveStatus(req)}` };
  }
  if (!store.decide(requestId, decision)) {
    return { status: 409, message: "could not record decision" };
  }
  return { status: 200, message: `recorded: ${decision}` };
}

export function createWebhookServer(store: ApprovalStore, secret: string): Server {
  return createServer((req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    // Decisions are POSTed by ntfy's action buttons. Reject anything else.
    if (req.method !== "POST" || url.pathname !== "/decide") {
      res.writeHead(404).end("not found");
      return;
    }
    const result = handleDecision(store, secret, url.searchParams);
    res.writeHead(result.status, { "Content-Type": "text/plain" }).end(result.message);
  });
}
