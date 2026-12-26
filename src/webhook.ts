import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { ApprovalStore } from "./approvals.js";
import { verifyDecision } from "./sign.js";

export interface DecisionResult {
  status: number;
  message: string;
}

// Pure handler: applies a decision only if the signature checks out and the
// request is still pending. A rejection that can be tied to a request is written
// to the audit log. Any other is counted (ADR 0006).
//
// A signature made for a phone setup names it, and works only while that setup
// is active (ADR 0011). ntfy's name none. The local server has no setups.
export function handleDecision(
  store: ApprovalStore,
  secret: string,
  params: URLSearchParams,
  approverId: string,
  isActiveSetup: (id: string) => boolean = () => false,
): DecisionResult {
  const requestId = params.get("request") ?? "";
  const decision = params.get("decision") ?? "";
  const expires = Number(params.get("expires"));
  const sig = params.get("sig") ?? "";
  const setup = params.get("setup") ?? undefined;
  // `by` is the setup that answered. Only a valid signature proves which.
  const reject = (status: number, message: string, by?: string): DecisionResult => {
    if (store.get(requestId)) {
      store.refuseRequest(requestId, "decide", "rejected", message, by);
    } else {
      store.countRefusal("decide", message.replaceAll(" ", "_"));
    }
    return { status, message };
  };

  if (decision !== "approved" && decision !== "denied") {
    return reject(400, "unknown decision");
  }
  if (!Number.isFinite(expires) || !verifyDecision(secret, requestId, decision, expires, sig, setup)) {
    return reject(403, "invalid signature");
  }
  if (setup !== undefined && !isActiveSetup(setup)) {
    return reject(409, "this phone setup is not active", setup);
  }
  const req = store.get(requestId);
  if (!req) return reject(404, "unknown request");
  if (store.effectiveStatus(req) !== "pending") {
    return reject(409, `already ${store.effectiveStatus(req)}`, setup);
  }
  if (!store.decide(requestId, decision, approverId, setup)) {
    return reject(409, "could not record decision", setup);
  }
  return { status: 200, message: `recorded: ${decision}` };
}

export function createWebhookServer(store: ApprovalStore, secret: string, approverId: string): Server {
  return createServer((req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    // Decisions are POSTed by ntfy's action buttons. Reject anything else.
    if (req.method !== "POST" || url.pathname !== "/decide") {
      res.writeHead(404).end("not found");
      return;
    }
    const result = handleDecision(store, secret, url.searchParams, approverId);
    res.writeHead(result.status, { "Content-Type": "text/plain" }).end(result.message);
  });
}
