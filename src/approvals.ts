import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { MAX_COMMAND_LENGTH, commandOf, describeCommand } from "./command.js";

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
  decidedVia?: string;
  approverId?: string;
  consumedAt?: number;
}

export type ConsumeResult =
  | { result: "consumed" }
  | { result: "refused"; reason: "not_found" | "hash_mismatch" | "not_approved" | "already_consumed" | "expired" };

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

interface RequestRow {
  id: string;
  action_type: string;
  target: string;
  params_json: string;
  summary: string;
  hash: string;
  status: "pending" | "approved" | "denied";
  created_at: number;
  expires_at: number;
  decided_at: number | null;
  decided_via: string | null;
  approver_id: string | null;
  consumed_at: number | null;
}

function toRequest(row: RequestRow): ApprovalRequest {
  return {
    id: row.id,
    action: {
      type: row.action_type,
      target: row.target,
      params: JSON.parse(row.params_json),
      summary: row.summary,
    },
    hash: row.hash,
    status: row.status,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    decidedAt: row.decided_at ?? undefined,
    decidedVia: row.decided_via ?? undefined,
    approverId: row.approver_id ?? undefined,
    consumedAt: row.consumed_at ?? undefined,
  };
}

function refusalReason(row: RequestRow, hash: string, now: number) {
  if (row.hash !== hash) return "hash_mismatch" as const;
  if (row.consumed_at !== null) return "already_consumed" as const;
  if (row.status !== "approved") return "not_approved" as const;
  if (row.expires_at <= now) return "expired" as const;
  return "not_approved" as const;
}

export class ApprovalStore {
  constructor(private db: DatabaseSync, private now: () => number = Date.now) {}

  // Writes one audit row. Only ever inserts; the database forbids updates and deletes.
  logEvent(requestId: string, actorId: string | null, event: string, detail?: unknown): void {
    this.db
      .prepare("INSERT INTO events (request_id, actor_id, event, detail_json, at) VALUES (?, ?, ?, ?, ?)")
      .run(requestId, actorId, event, detail === undefined ? null : JSON.stringify(detail), this.now());
  }

  create(action: Action, ttlMs: number, idempotencyKey: string | null = null): ApprovalRequest {
    const command = commandOf(action.params); // throws if malformed
    if (command && describeCommand(command).length > MAX_COMMAND_LENGTH) {
      throw new Error("command is too long to show in full on the phone; put it in a script");
    }
    const createdAt = this.now();
    const id = randomUUID();
    const hash = hashAction(action);
    this.db
      .prepare(`INSERT INTO requests
        (id, action_type, target, params_json, summary, hash, idempotency_key, status, created_at, expires_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`)
      .run(id, action.type, action.target, canonical(action.params), action.summary, hash,
        idempotencyKey, createdAt, createdAt + ttlMs);
    this.logEvent(id, null, "requested", { type: action.type, target: action.target, idempotency_key: idempotencyKey });
    return this.get(id)!;
  }

  // ADR 0002: the same key and action returns the existing request, so a
  // retry does not create a second question. A key reused for a different
  // action is rejected, never silently matched to the wrong request.
  createWithKey(action: Action, ttlMs: number, key: string): { request: ApprovalRequest; reused: boolean } {
    const row = this.db
      .prepare("SELECT * FROM requests WHERE idempotency_key = ?")
      .get(key) as RequestRow | undefined;
    if (row) {
      if (row.hash !== hashAction(action)) {
        throw new Error("idempotency_key already used for a different action");
      }
      this.logEvent(row.id, null, "reused", { idempotency_key: key });
      return { request: toRequest(row), reused: true };
    }
    return { request: this.create(action, ttlMs, key), reused: false };
  }

  get(id: string): ApprovalRequest | undefined {
    const row = this.db.prepare("SELECT * FROM requests WHERE id = ?").get(id) as RequestRow | undefined;
    return row ? toRequest(row) : undefined;
  }

  // Only a pending, unexpired request can be decided. The WHERE clause and the
  // trigger both enforce this, so a second decision changes nothing.
  decide(id: string, decision: "approved" | "denied", approverId: string, via = "phone"): boolean {
    const now = this.now();
    const result = this.db
      .prepare(`UPDATE requests
        SET status = ?, decided_at = ?, decided_via = ?, approver_id = ?
        WHERE id = ? AND status = 'pending' AND expires_at > ?`)
      .run(decision, now, via, approverId, id, now);
    if (result.changes !== 1) return false;
    this.logEvent(id, approverId, "decided", { decision, via });
    return true;
  }

  // ADR 0004: spend an approval. Succeeds at most once per request; the
  // WHERE clause and the trigger both guard against a second use.
  consume(id: string, hash: string): ConsumeResult {
    const now = this.now();
    const row = this.db.prepare("SELECT * FROM requests WHERE id = ?").get(id) as RequestRow | undefined;
    if (!row) return { result: "refused", reason: "not_found" };

    const result = this.db
      .prepare(`UPDATE requests SET consumed_at = ?
        WHERE id = ? AND hash = ? AND status = 'approved'
          AND consumed_at IS NULL AND expires_at > ?`)
      .run(now, id, hash, now);

    if (result.changes === 1) {
      this.logEvent(id, null, "consumed", { hash });
      return { result: "consumed" };
    }

    const reason = refusalReason(row, hash, now);
    this.logEvent(id, null, "refused", { reason });
    return { result: "refused", reason };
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
    const req = this.get(id);
    if (!req) return { result: "not_found" };
    const outcome: CheckResult =
      req.hash !== hash
        ? { result: "hash_mismatch" }
        : (() => {
            const status = this.effectiveStatus(req);
            if (status === "approved") return { result: "approved" };
            if (status === "denied") return { result: "denied" };
            if (status === "expired") return { result: "expired" };
            return { result: "pending" };
          })();
    this.logEvent(id, null, "checked", outcome);
    return outcome;
  }
}
