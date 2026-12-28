import assert from "node:assert/strict";
import { ApprovalStore, hashAction, type Action } from "../approvals.js";
import type { GateDatabase } from "../database.js";
import { PhoneSetups } from "../phone-setups.js";
import { signDecision } from "../sign.js";
import { handleDecision } from "../webhook.js";

// The rules of the store, including the attacks. store.test.ts runs every case
// here in a Durable Object, inside Cloudflare's runtime, so this file must not
// use Node's test runner.
export const OWNER = "owner";

export interface TestStore {
  db: GateDatabase;
  store: ApprovalStore;
  clock: { now: () => number; advance: (ms: number) => void };
}

// Time that moves only when a case says so.
export function testClock(start = 1_000_000) {
  let t = start;
  return { now: () => t, advance: (ms: number) => { t += ms; } };
}

type Run = (fresh: () => TestStore) => void;
export const storeCases = new Map<string, Run>();
function test(name: string, run: Run) {
  if (storeCases.has(name)) throw new Error(`two cases are named "${name}"`);
  storeCases.set(name, run);
}

const action: Action = {
  type: "merge_pr",
  target: "ronamaria15/journal#14",
  params: { commit: "a".repeat(40) },
  summary: "Merge PR #14 (dependency upgrade)",
};

// What GitHub said, when the gate asked. Without it there is no request.
export const FACTS = { title: "t", files: 1, checks: ["test"] };
// How an approval reads until its merge has ended.
const APPROVED = { result: "approved", merge: { result: "running" } };
const secret = "s".repeat(32);

// What the page on the phone sends, and the setup that is active in these cases.
const PHONE = "phone1";
const isActive = (setup: string) => setup === PHONE;
function pressParams(id: string, decision: string, expires: number, key = secret) {
  const sig = signDecision(key, id, decision, expires, PHONE);
  return new URLSearchParams({ request: id, decision, expires: String(expires), setup: PHONE, sig });
}

// The approval rules.

test("pending until decided, then approved with matching hash and approver recorded", (fresh) => {
  const { store } = fresh();
  const req = store.create(action, 60_000, FACTS);
  assert.deepEqual(store.check(req.id, req.hash), { result: "pending" });
  assert.equal(store.decide(req.id, "approved", OWNER), true);
  assert.deepEqual(store.check(req.id, req.hash), APPROVED);
  assert.equal(store.get(req.id)?.approverId, OWNER);
});

test("a changed action is rejected even if the original was approved", (fresh) => {
  const { store } = fresh();
  const req = store.create(action, 60_000, FACTS);
  store.decide(req.id, "approved", OWNER);
  const tampered = hashAction({ ...action, params: { commit: "b".repeat(40) } });
  assert.deepEqual(store.check(req.id, tampered), { result: "hash_mismatch" });
});

test("denied requests stay denied", (fresh) => {
  const { store } = fresh();
  const req = store.create(action, 60_000, FACTS);
  store.decide(req.id, "denied", OWNER);
  assert.deepEqual(store.check(req.id, req.hash), { result: "denied" });
  assert.equal(store.decide(req.id, "approved", OWNER), false);
});

test("unanswered requests expire (default deny) and cannot be decided late", (fresh) => {
  const { store, clock } = fresh();
  const req = store.create(action, 60_000, FACTS);
  clock.advance(60_000);
  assert.deepEqual(store.check(req.id, req.hash), { result: "expired" });
  assert.equal(store.decide(req.id, "approved", OWNER), false);
});

test("unknown request id is not found", (fresh) => {
  const { store } = fresh();
  assert.deepEqual(store.check("nope", "abc"), { result: "not_found" });
});

test("a decided request is never reused: a new request starts pending", (fresh) => {
  const { store } = fresh();
  const first = store.create(action, 60_000, FACTS);
  store.decide(first.id, "approved", OWNER);
  const second = store.create(action, 60_000, FACTS);
  assert.notEqual(second.id, first.id);
  assert.deepEqual(store.check(second.id, second.hash), { result: "pending" });
  assert.deepEqual(store.check(first.id, first.hash), APPROVED);
});

test("a denial does not block a later request for the same action", (fresh) => {
  const { store } = fresh();
  const first = store.create(action, 60_000, FACTS);
  store.decide(first.id, "denied", OWNER);
  const second = store.create(action, 60_000, FACTS);
  assert.equal(store.decide(second.id, "approved", OWNER), true);
  assert.deepEqual(store.check(second.id, second.hash), APPROVED);
});

test("an action whose details cannot be shown in full on the phone is rejected", (fresh) => {
  const { store } = fresh();
  for (const change of [{ params: { note: "x".repeat(2000) } }, { target: "x".repeat(2000) }, { type: "x".repeat(2000) },
    { params: { note: "\u202e".repeat(200) } }]) { // short, but long once escaped
    assert.throws(() => store.create({ ...action, ...change }, 60_000, FACTS), /too long/);
  }
});

test("a type, target, and summary that each fit alone, but not together, are rejected", (fresh) => {
  const { store, db } = fresh();
  for (const field of ["type", "target", "summary"]) {
    for (const text of ["x".repeat(2000), "\u202e".repeat(300)]) { // the second is long only once escaped
      assert.throws(() => store.createWithKey({ ...action, [field]: text }, 60_000, "attempt-0006-uuid", FACTS), /too long/, field);
    }
  }
  assert.throws(() => store.create({ ...action, target: "x".repeat(600), params: { note: "x".repeat(600) } }, 60_000, FACTS), /too long/);
  assert.deepEqual(db.all("SELECT id FROM requests"), []);
});

test("an action the database would change is rejected", (fresh) => {
  const { store, db } = fresh();
  // Half of a two-part character cannot be stored, and a number becomes text.
  // The phone and the merge would then get something nobody asked for.
  for (const field of ["type", "target", "summary"]) {
    for (const value of ["a\ud800b", 5]) {
      assert.throws(() => store.create({ ...action, [field]: value }, 60_000, FACTS), /cannot be stored exactly/, `${field} ${typeof value}`);
    }
  }
  assert.deepEqual(db.all("SELECT id FROM requests"), []);
});

// Idempotency keys (ADR 0002).

test("same key and action returns the existing request without a new one", (fresh) => {
  const { store } = fresh();
  const first = store.createWithKey(action, 60_000, "attempt-0001-uuid", FACTS);
  const retry = store.createWithKey(action, 60_000, "attempt-0001-uuid", FACTS);
  assert.equal(first.reused, false);
  assert.equal(retry.reused, true);
  assert.equal(retry.request.id, first.request.id);
});

test("a retry returns the current status, including a decision made in between", (fresh) => {
  const { store } = fresh();
  const first = store.createWithKey(action, 60_000, "attempt-0002-uuid", FACTS);
  store.decide(first.request.id, "approved", OWNER);
  const retry = store.createWithKey(action, 60_000, "attempt-0002-uuid", FACTS);
  assert.equal(retry.request.status, "approved");
});

test("same key with a different action is rejected", (fresh) => {
  const { store } = fresh();
  store.createWithKey(action, 60_000, "attempt-0003-uuid", FACTS);
  const changed = { ...action, params: { commit: "b".repeat(40) } };
  assert.throws(() => store.createWithKey(changed, 60_000, "attempt-0003-uuid", FACTS), /different action/);
});

test("no key creates a new request every time", (fresh) => {
  const { store } = fresh();
  const a = store.create(action, 60_000, FACTS);
  const b = store.create(action, 60_000, FACTS);
  assert.notEqual(a.id, b.id);
});

test("a retry is recorded in the audit log", (fresh) => {
  const { store, db } = fresh();
  const first = store.createWithKey(action, 60_000, "attempt-0004-uuid", FACTS);
  store.createWithKey(action, 60_000, "attempt-0004-uuid", FACTS);
  const rows = db.all<{ event: string }>("SELECT event FROM events WHERE request_id = ? ORDER BY seq", first.request.id);
  assert.deepEqual(rows.map((r) => r.event), ["requested", "merge_ready", "reused"]);
});

// The audit log and direct SQL attacks (ADR 0003).

test("every event for a request is recorded in order", (fresh) => {
  const { store, db } = fresh();
  const req = store.create(action, 60_000, FACTS);
  store.check(req.id, req.hash);
  store.decide(req.id, "approved", OWNER);
  store.check(req.id, req.hash);
  const rows = db.all<{ event: string; actor_id: string | null }>("SELECT event, actor_id FROM events WHERE request_id = ? ORDER BY seq", req.id);
  assert.deepEqual(rows.map((r) => r.event), ["requested", "merge_ready", "checked", "decided", "checked"]);
  assert.equal(rows[3].actor_id, OWNER);
});

test("the audit log cannot be updated or deleted, even with direct SQL", (fresh) => {
  const { store, db } = fresh();
  const req = store.create(action, 60_000, FACTS);
  assert.throws(() => db.all(`UPDATE events SET event = 'tampered' WHERE request_id = '${req.id}'`), /append-only/);
  assert.throws(() => db.all(`DELETE FROM events WHERE request_id = '${req.id}'`), /append-only/);
});

test("a decided request cannot change status, even with direct SQL", (fresh) => {
  const { store, db } = fresh();
  const req = store.create(action, 60_000, FACTS);
  store.decide(req.id, "approved", OWNER);
  assert.throws(
    () => db.all(`UPDATE requests SET status = 'denied' WHERE id = '${req.id}'`),
    /cannot change status/,
  );
});

test("an idempotency key cannot be stored twice, even with direct SQL", (fresh) => {
  const { store, db } = fresh();
  store.createWithKey(action, 60_000, "dup-key-0000001", FACTS);
  assert.throws(
    () => db.all(`INSERT INTO requests (id, action_type, target, params_json, summary, hash, idempotency_key, status, created_at, expires_at)
      VALUES ('x', 't', 't', '{}', 's', 'h', 'dup-key-0000001', 'pending', 0, 1)`),
    /UNIQUE/,
  );
});

// Single use (ADR 0004).

test("consumption and refusals are written to the audit log", (fresh) => {
  const { store, db } = fresh();
  const req = store.create(action, 60_000, FACTS);
  store.decide(req.id, "approved", OWNER);
  store.consume(req.id, req.hash);
  store.consume(req.id, req.hash);
  const rows = db.all<{ event: string }>("SELECT event FROM events WHERE request_id = ? ORDER BY seq", req.id);
  assert.deepEqual(rows.map((r) => r.event), ["requested", "merge_ready", "decided", "consumed", "refused"]);
});

test("the database refuses a second use of an approval, even with direct SQL", (fresh) => {
  const { store, db } = fresh();
  const req = store.create(action, 60_000, FACTS);
  store.decide(req.id, "approved", OWNER);
  store.consume(req.id, req.hash);
  assert.throws(
    () => db.all(`UPDATE requests SET consumed_at = 1 WHERE id = '${req.id}'`),
    /already used/,
  );
});

test("only an approved, unexpired, exact match can be spent, and only once", (fresh) => {
  const { store, clock } = fresh();
  const refused = (reason: string) => ({ result: "refused", reason });
  assert.deepEqual(store.consume("nope", "x"), refused("not_found"));

  const denied = store.create(action, 60_000, FACTS);
  store.decide(denied.id, "denied", OWNER);
  assert.deepEqual(store.consume(denied.id, denied.hash), refused("not_approved"));

  const req = store.create(action, 60_000, FACTS);
  assert.deepEqual(store.consume(req.id, req.hash), refused("not_approved"));
  store.decide(req.id, "approved", OWNER);
  assert.deepEqual(store.consume(req.id, "f".repeat(64)), refused("hash_mismatch"));
  assert.deepEqual(store.consume(req.id, req.hash), { result: "consumed" });
  assert.deepEqual(store.consume(req.id, req.hash), refused("already_consumed"));

  const late = store.create(action, 60_000, FACTS);
  store.decide(late.id, "approved", OWNER);
  clock.advance(60_000);
  assert.deepEqual(store.consume(late.id, late.hash), refused("expired"));
});

// Only merges (ADR 0019).

test("a request cannot be saved without what GitHub said about it", (fresh) => {
  const { store, db } = fresh();
  assert.throws(() => store.create(action, 60_000, undefined as never), /GitHub was not asked/);
  assert.throws(() => store.createWithKey(action, 60_000, "attempt-0013-uuid"), /GitHub was not asked/);
  assert.deepEqual([db.all("SELECT id FROM requests"), db.all("SELECT seq FROM events")], [[], []]);
});

test("an approval from before the gate only merged is never spent, and never read as approved", (fresh) => {
  const { store, db, clock } = fresh();
  const hash = hashAction(action);
  for (const status of ["approved", "pending"]) {
    db.all(`INSERT INTO requests (id, action_type, target, params_json, summary, hash, status, created_at, expires_at, decided_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`, status, action.type, action.target, JSON.stringify(action.params), action.summary, hash, status, clock.now() + HOUR, clock.now());
    for (const given of [hash, "wrong"]) assert.deepEqual(store.consume(status, given), { result: "refused", reason: "not_a_merge" });
    assert.equal(store.get(status)!.consumedAt, undefined);
    assert.deepEqual(refusedEvents(db, status), Array(2).fill({ reason: "not_a_merge" }));
  }
  assert.equal(store.check("approved", hash).result, "refused");
  assert.equal(store.check("pending", hash).result, "pending");
  // A signature that is right in every way does not approve it, and can deny it.
  const press = (decision: string) => handleDecision(store, secret, pressParams("pending", decision, clock.now() + HOUR), OWNER, isActive);
  assert.deepEqual(press("approved"), { status: 409, message: "the gate only merges, so this request cannot be approved" });
  assert.equal(store.get("pending")!.status, "pending");
  assert.equal(press("denied").status, 200);
});

// Phone decisions.

test("a valid button press records the decision and the approver", (fresh) => {
  const { store } = fresh();
  const req = store.create(action, 60_000, FACTS);
  const res = handleDecision(store, secret, pressParams(req.id, "approved", req.expiresAt), OWNER, isActive);
  assert.equal(res.status, 200);
  assert.deepEqual(store.check(req.id, req.hash), APPROVED);
  assert.equal(store.get(req.id)?.approverId, OWNER);
});

test("a forged signature is rejected, recorded, and changes nothing", (fresh) => {
  const { store, db } = fresh();
  const req = store.create(action, 60_000, FACTS);
  const res = handleDecision(store, secret, pressParams(req.id, "approved", req.expiresAt, "x".repeat(32)), OWNER, isActive);
  assert.equal(res.status, 403);
  assert.deepEqual(store.check(req.id, req.hash), { result: "pending" });
  const events = db.all<{ event: string }>("SELECT event FROM events WHERE request_id = ? ORDER BY seq", req.id);
  assert.ok(events.some((e) => e.event === "rejected"));
});

test("a press after expiry is rejected even with a valid signature", (fresh) => {
  const { store, clock } = fresh();
  const req = store.create(action, 60_000, FACTS);
  clock.advance(60_000);
  const res = handleDecision(store, secret, pressParams(req.id, "approved", req.expiresAt), OWNER, isActive);
  assert.equal(res.status, 409);
  assert.deepEqual(store.check(req.id, req.hash), { result: "expired" });
});

test("a second press on a decided request does not change it", (fresh) => {
  const { store } = fresh();
  const req = store.create(action, 60_000, FACTS);
  handleDecision(store, secret, pressParams(req.id, "denied", req.expiresAt), OWNER, isActive);
  const res = handleDecision(store, secret, pressParams(req.id, "approved", req.expiresAt), OWNER, isActive);
  assert.equal(res.status, 409);
  assert.deepEqual(store.check(req.id, req.hash), { result: "denied" });
});

test("unknown decision values and unknown requests are rejected", (fresh) => {
  const { store } = fresh();
  assert.equal(handleDecision(store, secret, pressParams("nope", "maybe", 1), OWNER, isActive).status, 400);
  assert.equal(handleDecision(store, secret, pressParams("nope", "approved", 1), OWNER, isActive).status, 404);
});

// A change and its audit event are saved together, or not at all (ADR 0005).
// These cases break the log, then check that the change did not happen either.

const breakLog = (db: GateDatabase) =>
  db.all("CREATE TRIGGER log_broken BEFORE INSERT ON events BEGIN SELECT RAISE(ABORT, 'log is broken'); END");

test("a request that cannot be logged is not created", (fresh) => {
  const { store, db } = fresh();
  breakLog(db);
  assert.throws(() => store.create(action, 60_000, FACTS), /log is broken/);
  assert.throws(() => store.createWithKey(action, 60_000, "attempt-0005-uuid", FACTS), /log is broken/);
  assert.deepEqual(db.all("SELECT id FROM requests"), []);
});

test("a decision that cannot be logged is not recorded", (fresh) => {
  const { store, db } = fresh();
  const req = store.create(action, 60_000, FACTS);
  breakLog(db);
  assert.throws(() => handleDecision(store, secret, pressParams(req.id, "approved", req.expiresAt), OWNER, isActive), /log is broken/);
  assert.equal(store.get(req.id)?.status, "pending");
});

test("a spend that cannot be logged does not succeed or use up the approval", (fresh) => {
  const { store, db } = fresh();
  const req = store.create(action, 60_000, FACTS);
  store.decide(req.id, "approved", OWNER);
  breakLog(db);
  assert.throws(() => store.consume(req.id, req.hash), /log is broken/);
  assert.equal(store.get(req.id)?.consumedAt, undefined);
});

// After 60 seconds the gate says that a merge which was not begun never will be
// (ADR 0014). So from then on, no approval may start one.
test("a merge can begin 59 seconds after the approval, and not after 60", (fresh) => {
  const { store, db, clock } = fresh();
  const [early, late] = [1, 2].map(() => store.create(action, 60 * 60_000, FACTS));
  for (const { id } of [early, late]) store.decide(id, "approved", OWNER);
  clock.advance(59_000);
  assert.deepEqual(store.mergeState(store.get(late.id)!), { result: "running" });
  assert.deepEqual(store.consume(early.id, early.hash), { result: "consumed" });
  clock.advance(1_000);
  assert.deepEqual(store.mergeState(store.get(late.id)!), { result: "not_merged", reason: "the gate stopped before it began" });
  assert.deepEqual(store.consume(late.id, late.hash), { result: "refused", reason: "expired" });
  assert.equal(store.get(late.id)!.consumedAt, undefined);
  assert.deepEqual(db.all<{ detail_json: string }>("SELECT detail_json FROM events WHERE event = 'refused' AND request_id = ?", late.id)
    .map((row) => row.detail_json), ['{"reason":"expired"}']);
});

// Refusals that belong to no request (ADR 0006).

test("refusals are counted per day, place, and reason", (fresh) => {
  const { store, db, clock } = fresh();
  store.countRefusal("spend", "wrong_credential");
  clock.advance(5);
  store.countRefusal("spend", "wrong_credential");
  store.countRefusal("mcp", "missing_credential");
  clock.advance(24 * 60 * 60_000);
  store.countRefusal("spend", "wrong_credential");
  assert.deepEqual(db.all("SELECT day, place, reason, count, last_at - first_at AS ms FROM refusals ORDER BY day, place").map((r) => ({ ...r as object })), [
    { day: "1970-01-01", place: "mcp", reason: "missing_credential", count: 1, ms: 0 },
    { day: "1970-01-01", place: "spend", reason: "wrong_credential", count: 2, ms: 5 },
    { day: "1970-01-02", place: "spend", reason: "wrong_credential", count: 1, ms: 0 },
  ]);
});

test("a refusal count can only go up by one, even with direct SQL", (fresh) => {
  const { store, db, clock } = fresh();
  store.countRefusal("spend", "wrong_credential");
  store.countRefusal("spend", "wrong_credential");
  for (const change of ["count = 1", "count = 2", "count = 9", "count = 3, day = 'x'", "count = 3, place = 'x'",
    "count = 3, reason = 'x'", "count = 3, first_at = 0", "count = 3, last_at = 0"]) {
    assert.throws(() => db.all(`UPDATE refusals SET ${change}`), /only go up/, change);
  }
  assert.throws(() => db.all("DELETE FROM refusals"), /cannot be deleted/);
  // Replacing a row fires no UPDATE or DELETE trigger, so it needs its own.
  const [row] = db.all<{ day: string; first_at: number; last_at: number }>("SELECT day, first_at, last_at FROM refusals");
  for (const [count, first, last] of [[1, row.first_at, row.last_at], [2, row.first_at, row.last_at], [9, row.first_at, row.last_at],
    [3, 0, row.last_at], [3, row.first_at, 0]]) {
    assert.throws(() => db.all("INSERT OR REPLACE INTO refusals (day, place, reason, count, first_at, last_at) VALUES (?, 'spend', 'wrong_credential', ?, ?, ?)",
      row.day, count, first, last), /only go up/, `replace with ${count}, ${first}, ${last}`);
  }
  // A clock that steps back must not stop the count.
  clock.advance(-10);
  store.countRefusal("spend", "wrong_credential");
  assert.equal(db.all<{ count: number }>("SELECT count FROM refusals")[0].count, 3);
});

// Limits (ADR 0007).

const HOUR = 60 * 60_000;
const refusals = (db: GateDatabase) => Object.fromEntries(
  db.all<{ name: string; count: number }>("SELECT place || ' ' || reason AS name, count FROM refusals").map((r) => [r.name, r.count]));

test("an agent cannot flood the phone: 5 new requests an hour and 20 a day", (fresh) => {
  const { store, db, clock } = fresh();
  const first = store.createWithKey(action, 48 * HOUR, "attempt-0007-uuid", FACTS).request;
  for (let i = 0; i < 4; i++) store.create(action, HOUR, FACTS);
  assert.throws(() => store.create(action, HOUR, FACTS), /too many/);
  assert.throws(() => store.createWithKey(action, HOUR, "attempt-0008-uuid", FACTS), /too many/);
  // The limit covers new questions only. A retry, an answer, and a spend work.
  assert.equal(store.createWithKey(action, HOUR, "attempt-0007-uuid", FACTS).reused, true);
  assert.equal(store.decide(first.id, "approved", OWNER), true);
  assert.deepEqual(store.consume(first.id, first.hash), { result: "consumed" });

  for (let hour = 1; hour < 4; hour++) {
    clock.advance(HOUR);
    for (let i = 0; i < 5; i++) store.create(action, HOUR, FACTS);
  }
  clock.advance(20 * HOUR);
  assert.throws(() => store.create(action, HOUR, FACTS), /too many/);
  // The limit is in the database, so a restart does not reset it.
  assert.throws(() => new ApprovalStore(db, clock.now).create(action, HOUR, FACTS), /too many/);
  assert.equal(db.all("SELECT id FROM requests").length, 20);
  clock.advance(HOUR); // the first five are now a day old
  store.create(action, HOUR, FACTS);
});

test("a flood of refusals is logged in ever larger blocks, even across restarts", (fresh) => {
  const { store, db, clock } = fresh();
  const refuse = (times: number, by = store) => { for (let i = 0; i < times; i++) by.countRefusal("spend", "wrong_credential"); };
  refuse(100);
  assert.deepEqual(refusals(db), { "spend wrong_credential": 100 });
  refuse(100); // one block covers them all
  assert.deepEqual(refusals(db), { "spend wrong_credential": 100, "spend wrong_credential_x100": 1 });
  refuse(1);
  assert.equal(refusals(db)["spend wrong_credential_x100"], 2);
  store.countRefusal("spend", "other_credential"); // no reason hides another
  assert.equal(refusals(db)["spend other_credential"], 1);

  // The attack: let the gate go to sleep between attempts, so it forgets how
  // full the block was. Each start opens a new block, and the blocks grow.
  for (let i = 0; i < 150; i++) refuse(1, new ApprovalStore(db, clock.now));
  assert.deepEqual(refusals(db), {
    "spend other_credential": 1, "spend wrong_credential": 100, "spend wrong_credential_x100": 100, "spend wrong_credential_x10000": 52,
  });
  clock.advance(24 * HOUR);
  refuse(1);
  assert.equal(db.all("SELECT day FROM refusals WHERE reason = 'wrong_credential'").length, 2);
});

test("a block that was not saved covers nothing", (fresh) => {
  const { store, db } = fresh();
  for (let i = 0; i < 100; i++) store.countRefusal("spend", "not_found");
  assert.throws(() => db.transaction(() => { store.countRefusal("spend", "not_found"); throw new Error("undo"); }), /undo/);
  assert.deepEqual(refusals(db), { "spend not_found": 100 });
  store.countRefusal("spend", "not_found");
  assert.equal(refusals(db)["spend not_found_x100"], 1);
});

test("forged decisions cannot fill the audit log or block the real one", (fresh) => {
  const { store, db } = fresh();
  const req = store.create(action, 60_000, FACTS);
  const press = (key: string) => handleDecision(store, secret, pressParams(req.id, "approved", req.expiresAt, key), OWNER, isActive).status;
  for (let i = 0; i < 250; i++) assert.equal(press("x".repeat(32)), 403);
  // 100 one by one, then one that covers the rest of the day.
  assert.equal(db.all("SELECT seq FROM events WHERE event = 'rejected'").length, 101);
  assert.deepEqual(refusals(db), { "decide known_request_invalid_signature": 100, "decide known_request_invalid_signature_x100": 2 });
  assert.equal(press(secret), 200);
  // Pressing again is a different reason, so the flood does not hide it.
  assert.equal(press(secret), 409);
  assert.equal(db.all(`SELECT seq FROM events WHERE detail_json = '{"reason":"already approved","setup":"${PHONE}"}'`).length, 1);
});

test("refused spends cannot fill the audit log or block a good one", (fresh) => {
  const { store, db } = fresh();
  const req = store.create(action, 60_000, FACTS);
  store.decide(req.id, "approved", OWNER);
  for (let i = 0; i < 250; i++) assert.deepEqual(store.consume(req.id, "wrong"), { result: "refused", reason: "hash_mismatch" });
  assert.equal(db.all("SELECT seq FROM events WHERE event = 'refused'").length, 101);
  assert.equal(refusals(db)["spend known_request_hash_mismatch_x100"], 2);
  assert.deepEqual(store.consume(req.id, req.hash), { result: "consumed" });
});

test("checking too often is refused, and does not block a request, a decision, or a spend", (fresh) => {
  const { store, db, clock } = fresh();
  const { request: req } = store.createWithKey(action, 48 * HOUR, "attempt-0009-uuid", FACTS);
  let checks = 0;
  while (store.check(req.id, req.hash).result === "pending" && checks < 5000) checks++;
  assert.equal(checks, 1198); // the request itself made the first two events
  assert.deepEqual(new ApprovalStore(db, clock.now).check(req.id, req.hash), { result: "rate_limited" });
  assert.throws(() => store.createWithKey(action, HOUR, "attempt-0009-uuid", FACTS), /too many/);
  // One more event says that checks and retries of this request were refused.
  assert.equal(db.all("SELECT seq FROM events").length, 1201);
  assert.equal(refusals(db)["mcp too_many_calls"], 2);

  store.create(action, HOUR, FACTS);
  assert.equal(store.decide(req.id, "approved", OWNER), true);
  // Even a real approval reads as "no" here. Nothing runs on it.
  assert.deepEqual(store.check(req.id, req.hash), { result: "rate_limited" });
  assert.deepEqual(store.consume(req.id, req.hash), { result: "consumed" });
  clock.advance(HOUR);
  assert.equal(store.check(req.id, req.hash).result, "approved");
});

// A refusal of a real request always leaves an event that names it (rule 4).

const refusedEvents = (db: GateDatabase, id: string) =>
  db.all<{ detail_json: string }>("SELECT detail_json FROM events WHERE request_id = ? AND event IN ('refused', 'rejected') ORDER BY seq", id)
    .map((r) => JSON.parse(r.detail_json));
const rest = (reason: string) => ({ reason, covers_rest_of_day: true });

test("a flood of refused spends on one request does not hide an attack on another", (fresh) => {
  const { store, db, clock } = fresh();
  const [a, b, c] = [1, 2, 3].map(() => store.create(action, 48 * HOUR, FACTS));
  for (const { id } of [a, b, c]) store.decide(id, "approved", OWNER);
  for (const { id, hash } of [a, b]) store.consume(id, hash);
  for (let i = 0; i < 300; i++) store.consume(a.id, a.hash); // replays
  for (let i = 0; i < 300; i++) store.consume(a.id, "wrong");
  assert.equal(refusedEvents(db, a.id).length, 202);

  store.consume(b.id, b.hash);
  store.consume(b.id, "wrong");
  store.consume(c.id, "wrong");
  assert.deepEqual(refusedEvents(db, b.id), [rest("already_consumed"), rest("hash_mismatch")]);
  assert.deepEqual(refusedEvents(db, c.id), [rest("hash_mismatch")]);
  assert.deepEqual(store.consume(c.id, c.hash), { result: "consumed" });

  // Repeats add nothing, even if the gate restarts before each one.
  for (let i = 0; i < 200; i++) new ApprovalStore(db, clock.now).consume(b.id, "wrong");
  assert.equal(refusedEvents(db, b.id).length, 2);
  // What was logged on one day does not cover the next.
  clock.advance(24 * HOUR);
  for (let i = 0; i < 300; i++) store.consume(a.id, "wrong");
  store.consume(b.id, "wrong");
  assert.deepEqual(refusedEvents(db, b.id).slice(2), [rest("hash_mismatch")]);
});

test("a flood of forged decisions on one request does not hide a forged one on another", (fresh) => {
  const { store, db } = fresh();
  const [a, b] = [1, 2].map(() => store.create(action, HOUR, FACTS));
  const press = (req: typeof a, key: string) => handleDecision(store, secret, pressParams(req.id, "approved", req.expiresAt, key), OWNER, isActive).status;
  for (let i = 0; i < 300; i++) press(a, "x".repeat(32));
  for (let i = 0; i < 50; i++) assert.equal(press(b, "x".repeat(32)), 403);
  assert.deepEqual(refusedEvents(db, b.id), [rest("invalid signature")]);
  assert.equal(press(b, secret), 200);
});

test("a check or retry that is refused for too many calls names its request", (fresh) => {
  const { store, db } = fresh();
  const a = store.create(action, 48 * HOUR, FACTS);
  const { request: b } = store.createWithKey(action, 48 * HOUR, "attempt-0010-uuid", FACTS);
  const { request: c } = store.createWithKey(action, 48 * HOUR, "attempt-0011-uuid", FACTS);
  while (store.check(a.id, a.hash).result !== "rate_limited");
  for (let i = 0; i < 50; i++) assert.deepEqual(store.check(b.id, "wrong"), { result: "rate_limited" });
  for (let i = 0; i < 50; i++) assert.throws(() => store.createWithKey(action, HOUR, "attempt-0011-uuid", FACTS), /too many/);
  for (const { id } of [a, b, c]) assert.deepEqual(refusedEvents(db, id), [rest("too_many_calls")]);
});

test("a used idempotency key with a different action is logged on the request it names", (fresh) => {
  const { store, db } = fresh();
  const { request } = store.createWithKey(action, HOUR, "attempt-0012-uuid", FACTS);
  for (let i = 0; i < 50; i++) {
    assert.throws(() => store.createWithKey({ ...action, target: "o/r#evil" }, HOUR, "attempt-0012-uuid", FACTS), /different action/);
  }
  assert.deepEqual(refusedEvents(db, request.id), [rest("different_action")]);
});

// The owner's one phone (ADR 0011).

const ownerCredential = "o".repeat(32);
const phone = (name: string) => ({ endpoint: `https://push.example/${name}`, p256dh: `${name} p256dh`, auth: `${name} auth` });

// A press of a button that was signed for this setup.
function answer({ store }: TestStore, setups: PhoneSetups, req: { id: string; expiresAt: number }, setup: string, key = secret) {
  const params = new URLSearchParams({ request: req.id, decision: "approved", expires: String(req.expiresAt), setup,
    sig: signDecision(key, req.id, "approved", req.expiresAt, setup) });
  return handleDecision(store, secret, params, OWNER, (id) => setups.active()?.id === id);
}

test("only the newest phone setup answers, and the log says which one did", (fresh) => {
  const gate = fresh();
  const { store, db, clock } = gate;
  const setups = new PhoneSetups(db, { webhookSecret: secret, ownerCredential }, clock.now);
  assert.equal(setups.active(), null);
  const req = store.create(action, HOUR, FACTS);
  assert.equal(answer(gate, setups, req, "nobody").status, 409);

  assert.equal(setups.add(phone("one")), null);
  const one = setups.active()!;
  clock.advance(5);
  assert.equal(setups.add(phone("two"))?.id, one.id);
  const two = setups.active()!;
  assert.deepEqual(setups.list(), [{ id: two.id, at: one.created_at + 5, active: true }, { id: one.id, at: one.created_at, active: false }]);

  assert.equal(answer(gate, setups, req, one.id).message, "this phone setup is not active");
  assert.equal(answer(gate, setups, req, two.id, "x".repeat(32)).status, 403);
  assert.equal(store.get(req.id)?.status, "pending");
  assert.equal(answer(gate, setups, req, two.id).status, 200);
  assert.equal(answer(gate, setups, req, two.id).status, 409); // the same answer again
  assert.deepEqual(refusedEvents(db, req.id), [
    { reason: "this phone setup is not active", setup: "nobody" }, { reason: "this phone setup is not active", setup: one.id },
    { reason: "invalid signature" }, // a forger's words are not logged
    { reason: "already approved", setup: two.id },
  ]);
  const [decided] = db.all<{ detail_json: string }>("SELECT detail_json FROM events WHERE event = 'decided'");
  assert.deepEqual(JSON.parse(decided.detail_json), { decision: "approved", via: "phone", setup: two.id });
});

test("a changed secret ends the newest setup, and an older one never counts again", (fresh) => {
  const { db, clock } = fresh();
  const open = (webhookSecret: string, ownerCredential: string) => new PhoneSetups(db, { webhookSecret, ownerCredential }, clock.now);
  open(secret, ownerCredential).add(phone("one"));
  assert.ok(open(secret, ownerCredential).active());
  for (const [webhookSecret, owner] of [[secret, "n".repeat(32)], ["n".repeat(32), ownerCredential]] as const) {
    assert.equal(open(webhookSecret, owner).active(), null);
  }
  assert.equal(open(secret, "n".repeat(32)).add(phone("two")), null);
  // With the first secret again, the first setup is still not the newest.
  assert.equal(open(secret, ownerCredential).active(), null);
});

test("phone setups and the push key can only be added, even with direct SQL", (fresh) => {
  const { db, clock } = fresh();
  const setups = new PhoneSetups(db, { webhookSecret: secret, ownerCredential }, clock.now);
  setups.add(phone("one"));
  setups.add(phone("two"));
  setups.savePushKey({ publicKey: "first", privateKey: "first" });
  setups.savePushKey({ publicKey: "second", privateKey: "second" }); // too late, so it changes nothing
  const everything = () => JSON.stringify([db.all("SELECT * FROM phone_setups"), db.all("SELECT * FROM push_key")]);
  const before = everything();
  assert.match(before, /"public_key":"first"/);
  const insert = (number: string, id: string, how = "INSERT") =>
    `${how} INTO phone_setups (number, id, endpoint, p256dh, auth, seal, created_at) SELECT ${number}, ${id}, 'x', 'x', 'x', 'x', 1 FROM phone_setups WHERE number = 1`;
  for (const sql of [
    "UPDATE phone_setups SET created_at = 1", "UPDATE phone_setups SET number = number + 5", "UPDATE OR REPLACE phone_setups SET number = 2 WHERE number = 1",
    "DELETE FROM phone_setups", "DELETE FROM phone_setups WHERE number = 2",
    insert("2", "'new'", "INSERT OR REPLACE"), insert("3", "id", "INSERT OR REPLACE"), // the same number, and the same id
    insert("9", "'new'"), insert("0", "'new'"), insert("NULL", "'new'"),
    `${insert("1", "'new'")} ON CONFLICT DO UPDATE SET endpoint = 'x'`,
  ]) assert.throws(() => db.all(sql), /only added to/, sql);
  for (const sql of ["UPDATE push_key SET private_key = 'x'", "DELETE FROM push_key", "INSERT INTO push_key VALUES ('x', 'x', 1)",
    "INSERT OR REPLACE INTO push_key (rowid, public_key, private_key, created_at) VALUES (1, 'x', 'x', 1)"]) {
    assert.throws(() => db.all(sql), /made once/, sql);
  }
  assert.equal(everything(), before);
});

test("changing any part of a setup's row makes it invalid", (fresh) => {
  const { db, clock } = fresh();
  const setups = new PhoneSetups(db, { webhookSecret: secret, ownerCredential }, clock.now);
  setups.add(phone("one"));
  db.all("DROP TRIGGER phone_setups_never_changed"); // so that only the seal is left to notice
  for (const column of ["number", "id", "endpoint", "p256dh", "auth", "seal", "created_at"]) {
    const [{ old }] = db.all<{ old: string | number }>(`SELECT ${column} AS old FROM phone_setups`);
    db.all(`UPDATE phone_setups SET ${column} = ?`, typeof old === "number" ? 5 : "");
    assert.equal(setups.active(), null, column);
    db.all(`UPDATE phone_setups SET ${column} = ?`, old);
    assert.ok(setups.active(), column);
  }
});
