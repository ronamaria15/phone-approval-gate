import { createHash, randomUUID } from "node:crypto";
import { commandOf, requireShowable } from "./command.js";
import type { GateDatabase } from "./database.js";
import type { MergeFacts, MergeState } from "./merge.js";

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
  | { result: "refused"; reason: "not_found" | "hash_mismatch" | "not_approved" | "already_consumed" | "expired" | "no_command" | "wrong_executor" };

export type CheckResult =
  | { result: "approved"; merge?: MergeState } // `merge` only if the gate itself merges
  | { result: "pending" }
  | { result: "denied" }
  | { result: "expired" }
  | { result: "hash_mismatch" }
  | { result: "not_found" }
  | { result: "rate_limited" };

// The limits, and why each has this size, are in ADR 0007.
const HOUR_MS = 60 * 60_000;
const MAX_NEW_REQUESTS = [{ count: 5, withinMs: HOUR_MS }, { count: 20, withinMs: 24 * HOUR_MS }];
const MAX_EVENTS_PER_HOUR = 1200;
// Each refusal is logged alone this many times a day. After that, in blocks.
const FULL_DETAIL = 100;
const LARGEST_BLOCK = 1_000_000;
// The gate never begins a merge later than this after the owner's answer, and
// one takes less than half of it. So after this, none can still be running.
const MERGE_ENDS_WITHIN_MS = 60_000;

export class LimitReached extends Error {
  constructor(readonly reason: "too_many_requests" | "too_many_calls", message: string) {
    super(message);
  }
}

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
  // The newest block of refusals under each name, and how much of it is used.
  private blocks = new Map<string, { count: number; used: number }>();

  constructor(private db: GateDatabase, private now: () => number = Date.now) {}

  // Writes one audit row. Only ever inserts; the database forbids updates and deletes.
  logEvent(requestId: string, actorId: string | null, event: string, detail?: unknown): void {
    this.db.all("INSERT INTO events (request_id, actor_id, event, detail_json, at) VALUES (?, ?, ?, ?, ?)",
      requestId, actorId, event, detail === undefined ? null : JSON.stringify(detail), this.now());
  }

  // ADR 0006: a refusal that belongs to no request, such as a wrong credential.
  // Counted, not listed, so a stranger cannot fill the database. Place and
  // reason must be fixed words, never something the caller sent.
  //
  // ADR 0007: the first 100 a day are counted one by one. After that, one more
  // on "<reason>_x100" stands for up to 100 refusals, and after 100 of those,
  // "_x10000" is used. The block is written before the refusals it covers, so
  // a restart can make the log say too many, never too few. Returns whether
  // this refusal was counted alone.
  countRefusal(place: string, reason: string): boolean {
    for (let size = 1; ; size *= 100) {
      const name = size === 1 ? reason : `${reason}_x${size}`;
      const key = `${place} ${name}`;
      const [row] = this.db.all<{ count: number }>("SELECT count FROM refusals WHERE day = ? AND place = ? AND reason = ?",
        this.today(), place, name);
      const count = row?.count ?? 0;
      // A block covers this only if the database still has it as the newest.
      const block = this.blocks.get(key);
      if (size > 1 && block?.count === count && block.used < size) {
        block.used++;
        return false;
      }
      if (count < FULL_DETAIL || size === LARGEST_BLOCK) {
        this.blocks.set(key, { count: this.addRefusal(place, name), used: 1 });
        return size === 1;
      }
    }
  }

  private today(): string {
    return new Date(this.now()).toISOString().slice(0, 10);
  }

  // One statement works out the next count, and a trigger refuses any other.
  private addRefusal(place: string, reason: string): number {
    const [{ count }] = this.db.all<{ count: number }>(`INSERT INTO refusals (day, place, reason, count, first_at, last_at)
        SELECT ?1, ?2, ?3, COALESCE(MAX(count), 0) + 1, COALESCE(MIN(first_at), ?4), MAX(COALESCE(MAX(last_at), ?4), ?4)
        FROM refusals WHERE day = ?1 AND place = ?2 AND reason = ?3
        ON CONFLICT (day, place, reason) DO UPDATE SET count = excluded.count, last_at = excluded.last_at
        RETURNING count`,
      this.today(), place, reason, this.now());
    return count;
  }

  // Whether this place has refused so much today that a bad caller now gets
  // only "too many". Never ask this about a caller who proved who they are.
  isFlooded(place: string): boolean {
    const [{ n }] = this.db.all<{ n: number | null }>("SELECT SUM(count) AS n FROM refusals WHERE day = ? AND place = ?", this.today(), place);
    return (n ?? 0) > FULL_DETAIL;
  }

  // A refusal of a real request goes in the audit log. All requests share the
  // first 100 a day that are logged one by one. After that, each request still
  // gets its own event, so a flood on one cannot hide another (ADR 0007).
  // `setup` is the phone that was refused, if a valid signature names one.
  refuseRequest(id: string, place: string, event: "refused" | "rejected", reason: string, setup?: string): void {
    if (this.countRefusal(place, `known_request_${reason.replaceAll(" ", "_")}`)) this.logEvent(id, null, event, { reason, setup });
    else this.noteRefusal(id, event, reason, setup);
  }

  // Writes one event that covers this refusal and any more like it today, for
  // this request and reason. The log itself says whether it is there already,
  // so repeats and restarts add nothing. How many there were is only in the
  // count, which the caller must add. An unknown id has no log to go in.
  noteRefusal(id: string, event: "refused" | "rejected", reason: string, setup?: string): void {
    const detail = { reason, setup, covers_rest_of_day: true };
    const today = Date.parse(this.today());
    const noted = this.db.all(`SELECT 1 FROM events INDEXED BY events_refused
        WHERE event IN ('refused', 'rejected') AND request_id = ? AND event = ? AND detail_json = ? AND at >= ? AND at < ? LIMIT 1`,
      id, event, JSON.stringify(detail), today, today + 24 * HOUR_MS);
    if (noted.length === 0 && this.get(id)) this.logEvent(id, null, event, detail);
  }

  // Rows are never deleted, so the event this many back shows how fast the log
  // is growing. Reads one row, however long the log is.
  private isLogBusy(): boolean {
    const [row] = this.db.all<{ at: number }>("SELECT at FROM events WHERE seq = (SELECT MAX(seq) FROM events) - ?", MAX_EVENTS_PER_HOUR - 1);
    return row !== undefined && row.at > this.now() - HOUR_MS;
  }

  // `facts` are there only if the gate asked GitHub first, and will merge this
  // itself. No other request can ever merge (ADR 0014).
  create(action: Action, ttlMs: number, idempotencyKey: string | null = null, facts?: MergeFacts): ApprovalRequest {
    return this.db.transaction(() => this.insert(action, ttlMs, idempotencyKey, facts));
  }

  // Throws if there were too many new requests. Each one reaches the owner's
  // phone, and a flood of them makes a mistaken Approve more likely, so the
  // database is asked, not the agent. insert() always calls this. Calling it
  // earlier as well only saves work.
  requireRoom(now = this.now()): void {
    for (const { count, withinMs } of MAX_NEW_REQUESTS) {
      const [row] = this.db.all<{ created_at: number }>("SELECT created_at FROM requests ORDER BY rowid DESC LIMIT 1 OFFSET ?", count - 1);
      if (row && row.created_at > now - withinMs) {
        throw new LimitReached("too_many_requests", `too many new requests: at most ${count} every ${withinMs === HOUR_MS ? "hour" : "24 hours"}. Try again later`);
      }
    }
  }

  private insert(action: Action, ttlMs: number, idempotencyKey: string | null, facts?: MergeFacts): ApprovalRequest {
    requireShowable(action);
    const createdAt = this.now();
    this.requireRoom(createdAt);
    const id = randomUUID();
    const hash = hashAction(action);
    this.db.all(`INSERT INTO requests
        (id, action_type, target, params_json, summary, hash, idempotency_key, status, created_at, expires_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
      id, action.type, action.target, canonical(action.params), action.summary, hash,
      idempotencyKey, createdAt, createdAt + ttlMs);
    this.logEvent(id, null, "requested", { type: action.type, target: action.target, idempotency_key: idempotencyKey });
    if (facts) this.logEvent(id, null, "merge_ready", facts);
    // The phone and the executor both get the stored action. It must be the one
    // that was asked for, and throwing here undoes the insert.
    const stored = this.get(id)!;
    if (hashAction(stored.action) !== hash) throw new Error("this action cannot be stored exactly");
    return stored;
  }

  // ADR 0002: the same key and action returns the existing request, so a
  // retry does not create a second question. A key reused for a different
  // action is rejected, never silently matched to the wrong request.
  createWithKey(action: Action, ttlMs: number, key: string, facts?: MergeFacts): { request: ApprovalRequest; reused: boolean } {
    const outcome = this.db.transaction(() => {
      const [row] = this.db.all<RequestRow>("SELECT * FROM requests WHERE idempotency_key = ?", key);
      if (row) {
        // These errors are thrown below, because throwing here would undo the note.
        if (row.hash !== hashAction(action)) {
          this.noteRefusal(row.id, "refused", "different_action");
          return new Error("idempotency_key already used for a different action");
        }
        if (this.isLogBusy()) {
          this.noteRefusal(row.id, "refused", "too_many_calls");
          return new LimitReached("too_many_calls", "too many calls in the last hour. Try again later");
        }
        this.logEvent(row.id, null, "reused", { idempotency_key: key });
        return { request: toRequest(row), reused: true };
      }
      return { request: this.insert(action, ttlMs, key, facts), reused: false };
    });
    if (outcome instanceof Error) throw outcome;
    return outcome;
  }

  hasKey(key: string): boolean {
    return this.db.all("SELECT 1 FROM requests WHERE idempotency_key = ?", key).length > 0;
  }

  private mergeEvent<T>(id: string, event: "merge_ready" | "merge_ended"): T | undefined {
    const [row] = this.db.all<{ detail_json: string }>(`SELECT detail_json FROM events INDEXED BY events_merge
        WHERE event IN ('merge_ready', 'merge_ended') AND request_id = ? AND event = ?`, id, event);
    return row && JSON.parse(row.detail_json) as T;
  }

  mergeFacts(id: string): MergeFacts | undefined {
    return this.mergeEvent(id, "merge_ready");
  }

  endMerge(id: string, outcome: MergeState): void {
    this.logEvent(id, null, "merge_ended", outcome);
  }

  // How the merge of an approved request ended, if the gate merges it. If the
  // gate stopped in between, there is no entry. Whether the approval was spent
  // then says what can have happened.
  mergeState(req: ApprovalRequest): MergeState | undefined {
    if (req.status !== "approved" || !this.mergeFacts(req.id)) return undefined;
    const ended = this.mergeEvent<MergeState>(req.id, "merge_ended");
    if (ended) return ended;
    if (this.now() < req.decidedAt! + MERGE_ENDS_WITHIN_MS) return { result: "running" };
    return req.consumedAt === undefined
      ? { result: "not_merged", reason: "the gate stopped before it began" }
      : { result: "unknown", reason: "the gate stopped before it could save the result" };
  }

  get(id: string): ApprovalRequest | undefined {
    const [row] = this.db.all<RequestRow>("SELECT * FROM requests WHERE id = ?", id);
    return row ? toRequest(row) : undefined;
  }

  // Only a pending, unexpired request can be decided. The WHERE clause and the
  // trigger both enforce this, so a second decision changes nothing. The log
  // says which phone setup answered, if the signature names one.
  decide(id: string, decision: "approved" | "denied", approverId: string, setup?: string): boolean {
    const via = "phone";
    const now = this.now();
    return this.db.transaction(() => {
      const changed = this.db.all(`UPDATE requests
        SET status = ?, decided_at = ?, decided_via = ?, approver_id = ?
        WHERE id = ? AND status = 'pending' AND expires_at > ?
        RETURNING id`, decision, now, via, approverId, id, now);
      if (changed.length !== 1) return false;
      this.logEvent(id, approverId, "decided", { decision, via, setup });
      return true;
    });
  }

  // ADR 0004: spend an approval. Succeeds at most once per request; the
  // WHERE clause and the trigger both guard against a second use. An executor
  // that can only run commands says so, and then an approval without one is
  // refused and not used up.
  // An approval that the gate itself merges from is refused here too, and one
  // that it does not merge from is refused by consumeForMerge.
  consume(id: string, hash: string, commandOnly = false): ConsumeResult {
    return this.spend(id, hash, commandOnly, false);
  }

  consumeForMerge(id: string, hash: string): ConsumeResult {
    return this.spend(id, hash, false, true);
  }

  private spend(id: string, hash: string, commandOnly: boolean, forMerge: boolean): ConsumeResult {
    const now = this.now();
    return this.db.transaction((): ConsumeResult => {
      const [row] = this.db.all<RequestRow>("SELECT * FROM requests WHERE id = ?", id);
      if (!row) {
        this.countRefusal("spend", "not_found");
        return { result: "refused", reason: "not_found" };
      }
      const late = forMerge && (row.decided_at ?? 0) + MERGE_ENDS_WITHIN_MS <= now;
      if (forMerge !== (this.mergeFacts(id) !== undefined) || late) {
        const reason = late ? "expired" : "wrong_executor";
        this.refuseRequest(id, "spend", "refused", reason);
        return { result: "refused", reason };
      }
      if (commandOnly && !commandOf(JSON.parse(row.params_json))) {
        this.refuseRequest(id, "spend", "refused", "no_command");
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
      this.refuseRequest(id, "spend", "refused", reason);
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
    if (this.isLogBusy()) {
      this.countRefusal("mcp", "too_many_calls");
      this.noteRefusal(id, "refused", "too_many_calls");
      return { result: "rate_limited" };
    }
    const outcome: CheckResult =
      req.hash !== hash
        ? { result: "hash_mismatch" }
        : (() => {
            const status = this.effectiveStatus(req);
            const merge = this.mergeState(req);
            if (status === "approved") return merge ? { result: "approved", merge } : { result: "approved" };
            if (status === "denied") return { result: "denied" };
            if (status === "expired") return { result: "expired" };
            return { result: "pending" };
          })();
    this.logEvent(id, null, "checked", outcome);
    return outcome;
  }
}
