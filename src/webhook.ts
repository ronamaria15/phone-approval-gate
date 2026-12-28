import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { ApprovalStore } from "./approvals.js";
import { describeAction, describeSummary } from "./command.js";
import { describeFacts, describeMerge, describePull } from "./merge.js";
import { sameHex, signView, verifyDecision } from "./sign.js";

export interface DecisionResult {
  status: number;
  message: string;
}

// Whether this is the phone setup whose signatures work now.
type IsActive = (setup: string) => boolean;
const INACTIVE = "this phone setup is not active";

// A rejection that can be tied to a request is written to the audit log. Any
// other is counted (ADR 0006). `by` is the setup that asked. Only a valid
// signature proves which.
const rejecter = (store: ApprovalStore, place: string, requestId: string) =>
  (status: number, message: string, by?: string): DecisionResult => {
    if (store.get(requestId)) {
      store.refuseRequest(requestId, place, "rejected", message, by);
    } else {
      store.countRefusal(place, message.replaceAll(" ", "_"));
    }
    return { status, message };
  };

// Pure handler: applies a decision only if the signature checks out and the
// request is still pending.
//
// A signature names the phone setup it was made for, and works only while that
// setup is active (ADR 0011). A decision that names none is refused (ADR 0017).
export function handleDecision(
  store: ApprovalStore,
  secret: string,
  params: URLSearchParams,
  approverId: string,
  isActive: IsActive,
): DecisionResult {
  const requestId = params.get("request") ?? "";
  const decision = params.get("decision") ?? "";
  const expires = Number(params.get("expires"));
  const sig = params.get("sig") ?? "";
  const setup = params.get("setup") ?? "";
  const reject = rejecter(store, "decide", requestId);

  if (decision !== "approved" && decision !== "denied") {
    return reject(400, "unknown decision");
  }
  if (!Number.isFinite(expires) || !verifyDecision(secret, requestId, decision, expires, sig, setup)) {
    return reject(403, "invalid signature");
  }
  if (!isActive(setup)) return reject(409, INACTIVE, setup);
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

// Pure handler: gives the page on the phone the whole text of one request, as
// JSON. It changes nothing, and never gives out a signature (ADR 0009).
export function handleView(store: ApprovalStore, secret: string, params: URLSearchParams, isActive: IsActive): DecisionResult {
  const requestId = params.get("request") ?? "";
  const expires = Number(params.get("expires"));
  const setup = params.get("setup") ?? "";
  const reject = rejecter(store, "approve", requestId);

  if (!Number.isFinite(expires) || !sameHex(params.get("sig") ?? "", signView(secret, requestId, expires, setup))) {
    return reject(403, "invalid view signature");
  }
  if (!isActive(setup)) return reject(409, INACTIVE, setup);
  const req = store.get(requestId);
  if (!req) return reject(404, "unknown request");
  const facts = store.mergeFacts(requestId);
  const merge = store.mergeState(req);
  return {
    status: 200,
    // "action" always has everything, also for a page that was opened before an
    // update. "pull" has the same in the order that the owner reads it.
    message: JSON.stringify({
      status: store.effectiveStatus(req), action: describeAction(req.action) + (facts ? `\n${describeFacts(facts)}` : ""), pull: facts && describePull(req.action, facts),
      ...(merge && { merge: describeMerge(merge), running: merge.result === "running" }), summary: describeSummary(req.action), expires: req.expiresAt, now: Date.now(),
    }),
  };
}

// The local server has no phone setups, so it refuses every decision, and logs
// it. It goes in task 4.2.
export function createWebhookServer(store: ApprovalStore, secret: string, approverId: string): Server {
  return createServer((req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (req.method !== "POST" || url.pathname !== "/decide") {
      res.writeHead(404).end("not found");
      return;
    }
    const result = handleDecision(store, secret, url.searchParams, approverId, () => false);
    res.writeHead(result.status, { "Content-Type": "text/plain" }).end(result.message);
  });
}
