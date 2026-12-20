import { createHash, randomUUID } from "node:crypto";

// An action is structured data, not free text. The agent describes exactly
// what it wants to do; the approval is bound to that exact description.
export interface Action {
  type: string;                       // e.g. "merge_pr"
  target: string;                     // e.g. "ronamaria15/journal#14"
  params: Record<string, unknown>;    // exact parameters the executor will use
  summary: string;                    // short human-readable line for the phone
}

export type Status = "pending" | "approved" | "denied" | "expired";

export interface ApprovalRequest {
  id: string;
  action: Action;
  hash: string;
  status: Status;
  createdAt: number;
  expiresAt: number;
  decidedAt?: number;
}


export type CheckResult =
  | { result: "approved" }
  | { result: "pending" }
  | { result: "denied" }
  | { result: "expired" }
  | { result: "hash_mismatch" }
  | { result: "not_found" };

// Stable JSON: sort object keys so the same action always gives the same hash.
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const keys = Object.keys(value as object).sort();
    return `{${keys
      .map((k) => `${JSON.stringify(k)}:${canonical((value as Record<string, unknown>)[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

export function hashAction(action: Action): string {
  return createHash("sha256").update(canonical(action)).digest("hex");
}

export class ApprovalStore {
  private requests = new Map<string, ApprovalRequest>();
  private keys = new Map<string, string>(); // idempotency key -> request id

  constructor(private now: () => number = Date.now) {}

  create(action: Action, ttlMs: number): ApprovalRequest {
    const createdAt = this.now();
    const request: ApprovalRequest = {
      id: randomUUID(),
      action,
      hash: hashAction(action),
      status: "pending",
      createdAt,
      expiresAt: createdAt + ttlMs,
    };
    this.requests.set(request.id, request);
    return request;
  }

  // ADR 0002: the same key and action returns the existing request, so a
  // retry does not create a second question. A key reused for a different
  // action is rejected, never silently matched to the wrong request.
  createWithKey(action: Action, ttlMs: number, key: string): { request: ApprovalRequest; reused: boolean } {
    const existingId = this.keys.get(key);
    if (existingId) {
      const existing = this.requests.get(existingId)!;
      if (existing.hash !== hashAction(action)) {
        throw new Error("idempotency_key already used for a different action");
      }
      return { request: existing, reused: true };
    }
    const request = this.create(action, ttlMs);
    this.keys.set(key, request.id);
    return { request, reused: false };
  }

  get(id: string): ApprovalRequest | undefined {
    return this.requests.get(id);
  }

  // Only a pending request can be decided, and only before it expires.
  decide(id: string, decision: "approved" | "denied"): boolean {
    const req = this.requests.get(id);
    if (!req || this.effectiveStatus(req) !== "pending") return false;
    req.status = decision;
    req.decidedAt = this.now();
    return true;
  }

  // The status the outside world should see. Expiry is computed from time,
  // so a request nobody answered becomes "expired" with no background job.
  effectiveStatus(req: ApprovalRequest): Status {
    if (req.status === "pending" && this.now() >= req.expiresAt) return "expired";
    return req.status;
  }

  // The executor calls this with the hash of the action it is about to run.
  // Approval only counts if the hash matches what was approved.
  check(id: string, hash: string): CheckResult {
    const req = this.requests.get(id);
    if (!req) return { result: "not_found" };
    if (req.hash !== hash) return { result: "hash_mismatch" };
    const status = this.effectiveStatus(req);
    return { result: status === "approved" ? "approved" : status === "denied" ? "denied" : status === "expired" ? "expired" : "pending" };
  }
}
