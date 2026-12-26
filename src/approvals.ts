import { createHash, randomUUID } from "node:crypto";
import { commandOf, requireShowable } from "./command.js";
import type { GateDatabase } from "./database.js";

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
  | { result: "refused"; reason: "not_found" | "hash_mismatch" | "not_approved" | "already_consumed" | "expired" | "no_command" };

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

// Every change and its audit event share one transaction, so neither is ever
// saved without the other (ADR 0005). A refusal is logged and returned, never
// thrown, because an error would undo its log entry too.
export class ApprovalStore {
  constructor(private db: GateDatabase, private now: () => number = Date.now) {}

  // Writes one audit row. Only ever inserts; the database forbids updates and deletes.
  logEvent(requestId: string, actorId: string | null, event: string, detail?: unknown): void {
    this.db.all("INSERT INTO events (request_id, actor_id, event, detail_json, at) VALUES (?, ?, ?, ?, ?)",
      requestId, actorId, event, detail === undefined ? null : JSON.stringify(detail), this.now());
  }

  // ADR 0006: a refusal that belongs to no request, such as a wrong credential.
  // Counted, not listed, so a stranger cannot fill the database. Place and
  // reason must be fixed words, never something the caller sent. One statement
  // works out the next count, and a trigger refuses any other.
  countRefusal(place: string, reason: string): void {
    const now = this.now();
    this.db.all(`INSERT INTO refusals (day, place, reason, count, first_at, last_at)
        SELECT ?1, ?2, ?3, COALESCE(MAX(count), 0) + 1, COALESCE(MIN(first_at), ?4), MAX(COALESCE(MAX(last_at), ?4), ?4)
        FROM refusals WHERE day = ?1 AND place = ?2 AND reason = ?3
        ON CONFLICT (day, place, reason) DO UPDATE SET count = excluded.count, last_at = excluded.last_at`,
      new Date(now).toISOString().slice(0, 10), place, reason, now);
  }

  create(action: Action, ttlMs: number, idempotencyKey: string | null = null): ApprovalRequest {
    return this.db.transaction(() => this.insert(action, ttlMs, idempotencyKey));
  }

  private insert(action: Action, ttlMs: number, idempotencyKey: string | null): ApprovalRequest {
    requireShowable(action);
    const createdAt = this.now();
    const id = randomUUID();
    const hash = hashAction(action);
    this.db.all(`INSERT INTO requests
        (id, action_type, target, params_json, summary, hash, idempotency_key, status, created_at, expires_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
      id, action.type, action.target, canonical(action.params), action.summary, hash,
      idempotencyKey, createdAt, createdAt + ttlMs);
    this.logEvent(id, null, "requested", { type: action.type, target: action.target, idempotency_key: idempotencyKey });
    // The phone and the executor both get the stored action. It must be the one
    // that was asked for, and throwing here undoes the insert.
    const stored = this.get(id)!;
    if (hashAction(stored.action) !== hash) throw new Error("this action cannot be stored exactly");
    return stored;
  }

  // ADR 0002: the same key and action returns the existing request, so a
  // retry does not create a second question. A key reused for a different
  // action is rejected, never silently matched to the wrong request.
  createWithKey(action: Action, ttlMs: number, key: string): { request: ApprovalRequest; reused: boolean } {
    return this.db.transaction(() => {
      const [row] = this.db.all<RequestRow>("SELECT * FROM requests WHERE idempotency_key = ?", key);
      if (row) {
        if (row.hash !== hashAction(action)) {
          throw new Error("idempotency_key already used for a different action");
        }
        this.logEvent(row.id, null, "reused", { idempotency_key: key });
        return { request: toRequest(row), reused: true };
      }
      return { request: this.insert(action, ttlMs, key), reused: false };
    });
  }

  get(id: string): ApprovalRequest | undefined {
    const [row] = this.db.all<RequestRow>("SELECT * FROM requests WHERE id = ?", id);
    return row ? toRequest(row) : undefined;
  }

  // Only a pending, unexpired request can be decided. The WHERE clause and the
  // trigger both enforce this, so a second decision changes nothing.
  decide(id: string, decision: "approved" | "denied", approverId: string, via = "phone"): boolean {
    const now = this.now();
    return this.db.transaction(() => {
      const changed = this.db.all(`UPDATE requests
        SET status = ?, decided_at = ?, decided_via = ?, approver_id = ?
        WHERE id = ? AND status = 'pending' AND expires_at > ?
        RETURNING id`, decision, now, via, approverId, id, now);
      if (changed.length !== 1) return false;
      this.logEvent(id, approverId, "decided", { decision, via });
      return true;
    });
  }

  // ADR 0004: spend an approval. Succeeds at most once per request; the
  // WHERE clause and the trigger both guard against a second use. An executor
  // that can only run commands says so, and then an approval without one is
  // refused and not used up.
  consume(id: string, hash: string, commandOnly = false): ConsumeResult {
    const now = this.now();
    return this.db.transaction((): ConsumeResult => {
      const [row] = this.db.all<RequestRow>("SELECT * FROM requests WHERE id = ?", id);
      if (!row) {
        this.countRefusal("spend", "not_found");
        return { result: "refused", reason: "not_found" };
      }
      if (commandOnly && !commandOf(JSON.parse(row.params_json))) {
        this.logEvent(id, null, "refused", { reason: "no_command" });
        return { result: "refused", reason: "no_command" };
      }

      const changed = this.db.all(`UPDATE requests SET consumed_at = ?
        WHERE id = ? AND hash = ? AND status = 'approved'
          AND consumed_at IS NULL AND expires_at > ?
        RETURNING id`, now, id, hash, now);

      if (changed.length === 1) {
        this.logEvent(id, null, "consumed", { hash });
        return { result: "consumed" };
      }

      const reason = refusalReason(row, hash, now);
      this.logEvent(id, null, "refused", { reason });
      return { result: "refused", reason };
    });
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
    if (!req) {
      this.countRefusal("mcp", "not_found");
      return { result: "not_found" };
    }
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
