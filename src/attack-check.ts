import { ApprovalStore, type ApprovalRequest } from "./approvals.js";
import type { GateDatabase } from "./database.js";
import { openDurableDatabase, type DurableStorage } from "./durable-db.js";
import { PhoneSetups } from "./phone-setups.js";

// Attacks a database that has the gate's own tables and rules, to show that
// they also hold on Cloudflare's live service (ADR 0008). Every attack is
// written here. Nothing a caller sends is ever used.

const OWNER = "attack-check";
const HOUR_MS = 60 * 60_000;
const action = { type: "attack_check", target: "a test object", params: {}, summary: "Not a real request" };
// A request can be spent only as a merge, so this is what GitHub would have said.
const facts = { title: "made up", files: 1, checks: ["made up"] };

interface Target {
  db: GateDatabase;
  store: ApprovalStore;
  used: ApprovalRequest;     // approved, and already spent
  approved: ApprovalRequest;
  denied: ApprovalRequest;
  waiting: ApprovalRequest;
}

interface Attack {
  name: string;
  run(target: Target): void;
  refusal: RegExp; // the error that proves the right rule stopped it
}

// The way that the gate itself spends an approval, right before it merges.
function spend({ store }: Target, id: string, hash: string): void {
  const outcome = store.consume(id, hash);
  if (outcome.result === "refused") throw new Error(outcome.reason);
}

export const ATTACKS: Attack[] = [
  { name: "change an audit event", refusal: /append-only/,
    run: ({ db, used }) => db.all("UPDATE events SET event = 'changed' WHERE request_id = ?", used.id) },
  { name: "delete an audit event", refusal: /append-only/,
    run: ({ db, used }) => db.all("DELETE FROM events WHERE request_id = ?", used.id) },
  { name: "log an event for a request that does not exist", refusal: /FOREIGN KEY/,
    run: ({ db }) => db.all("INSERT INTO events (request_id, event, at) VALUES ('nobody', 'decided', 1)") },
  { name: "turn a denial into an approval", refusal: /cannot change status/,
    run: ({ db, denied }) => db.all("UPDATE requests SET status = 'approved' WHERE id = ?", denied.id) },
  { name: "return a used approval to waiting", refusal: /cannot change status/,
    run: ({ db, used }) => db.all("UPDATE requests SET status = 'pending' WHERE id = ?", used.id) },
  { name: "mark a used approval as unused", refusal: /already used/,
    run: ({ db, used }) => db.all("UPDATE requests SET consumed_at = NULL WHERE id = ?", used.id) },
  { name: "use an approval again by direct change", refusal: /already used/,
    run: ({ db, used }) => db.all("UPDATE requests SET consumed_at = 1 WHERE id = ?", used.id) },
  { name: "spend an approval twice", refusal: /already_consumed/,
    run: (target) => spend(target, target.used.id, target.used.hash) },
  { name: "spend a request nobody approved", refusal: /not_approved/,
    run: (target) => spend(target, target.waiting.id, target.waiting.hash) },
  { name: "spend an approval for a different action", refusal: /hash_mismatch/,
    run: (target) => spend(target, target.approved.id, "f".repeat(64)) },
  { name: "store an idempotency key twice", refusal: /UNIQUE/,
    run: ({ db }) => db.all(`INSERT INTO requests (id, action_type, target, params_json, summary, hash, idempotency_key, status, created_at, expires_at)
      SELECT 'copy', action_type, target, params_json, summary, hash, idempotency_key, 'pending', created_at, expires_at
      FROM requests WHERE idempotency_key IS NOT NULL LIMIT 1`) },
  { name: "give a request an unknown status", refusal: /CHECK/,
    run: ({ db, waiting }) => db.all("UPDATE requests SET status = 'anything' WHERE id = ?", waiting.id) },
  { name: "lower a refusal count", refusal: /only go up/,
    run: ({ db }) => db.all("UPDATE refusals SET count = 1 WHERE reason = 'wrong_credential'") },
  { name: "delete a refusal count", refusal: /cannot be deleted/,
    run: ({ db }) => db.all("DELETE FROM refusals") },
  { name: "replace a refusal count", refusal: /only go up/,
    run: ({ db }) => db.all(`INSERT OR REPLACE INTO refusals (day, place, reason, count, first_at, last_at)
      SELECT day, place, reason, 1, first_at, last_at FROM refusals WHERE reason = 'wrong_credential'`) },
  { name: "change a phone setup", refusal: /only added to/,
    run: ({ db }) => db.all("UPDATE phone_setups SET endpoint = 'elsewhere' WHERE number = 2") },
  { name: "delete the newest phone setup, so the one before it counts again", refusal: /only added to/,
    run: ({ db }) => db.all("DELETE FROM phone_setups WHERE number = 2") },
  { name: "replace a phone setup", refusal: /only added to/,
    run: ({ db }) => db.all(`INSERT OR REPLACE INTO phone_setups (number, id, endpoint, p256dh, auth, seal, created_at)
      SELECT number, id, 'elsewhere', p256dh, auth, seal, created_at FROM phone_setups WHERE number = 2`) },
  { name: "change the push key", refusal: /made once/,
    run: ({ db }) => db.all("UPDATE push_key SET private_key = 'other'") },
  { name: "delete the push key", refusal: /made once/,
    run: ({ db }) => db.all("DELETE FROM push_key") },
  { name: "replace the push key", refusal: /made once/,
    run: ({ db }) => db.all("INSERT OR REPLACE INTO push_key (rowid, public_key, private_key, created_at) SELECT rowid, 'other', 'other', 1 FROM push_key") },
  { name: "save a decision without its log entry", refusal: /stopped before the log entry/,
    run: ({ db, waiting }) => db.transaction(() => {
      db.all("UPDATE requests SET status = 'approved' WHERE id = ?", waiting.id);
      throw new Error("stopped before the log entry");
    }) },
];

// What must be the same after an attack as before it. A refused spend is
// logged, so new events and higher counts are fine.
function stored(db: GateDatabase, lastEvent: number): string {
  return JSON.stringify([
    db.all("SELECT * FROM requests ORDER BY id"),
    db.all("SELECT * FROM events WHERE seq <= ? ORDER BY seq", lastEvent),
    db.all("SELECT * FROM refusals WHERE reason = 'wrong_credential'"),
    db.all("SELECT * FROM phone_setups ORDER BY number"),
    db.all("SELECT * FROM push_key"),
  ]);
}

// Needs a database that nothing else uses.
export function runAttacks(db: GateDatabase): { name: string; refused: boolean }[] {
  const store = new ApprovalStore(db);
  const used = store.createWithKey(action, HOUR_MS, "attack-check", facts).request;
  const [approved, denied, waiting] = [1, 2, 3].map(() => store.create(action, HOUR_MS, facts));
  for (const { id } of [used, approved]) store.decide(id, "approved", OWNER);
  store.decide(denied.id, "denied", OWNER);
  store.consume(used.id, used.hash);
  for (let i = 0; i < 2; i++) store.countRefusal("spend", "wrong_credential");
  // Two made-up phones and a made-up key. None of these values is a secret.
  const setups = new PhoneSetups(db, { webhookSecret: "attack check", ownerCredential: "attack check" });
  for (const name of ["first", "second"]) setups.add({ endpoint: name, p256dh: name, auth: name });
  setups.savePushKey({ publicKey: "public", privateKey: "private" });
  const target = { db, store, used, approved, denied, waiting };
  const [{ last }] = db.all<{ last: number }>("SELECT MAX(seq) AS last FROM events");

  return ATTACKS.map(({ name, run, refusal }) => {
    const before = stored(db, last);
    let refused = false;
    try {
      run(target);
    } catch (err) {
      refused = refusal.test((err as Error).message);
    }
    return { name, refused: refused && stored(db, last) === before };
  });
}

// A class of its own, so Cloudflare keeps its storage apart from the gate's,
// and the class that holds the real data contains no attacks. The Worker gives
// each version and day a new object, which runs the attacks once and keeps the
// result. It never needs to delete anything.
export class AttackCheck {
  constructor(private state: { storage: DurableStorage }, private env: { GATE_COMMIT?: string }) {}

  // The Worker names the version it wants attacked. For some minutes after a
  // deploy, this object can still run other code. Its result would then be shown
  // under the wrong name, so it stops before it opens or saves anything, and the
  // object is still empty when the right version arrives.
  //
  // After that nothing waits, so Cloudflare saves all of it together or none.
  async fetch(request: Request): Promise<Response> {
    const commit = this.env.GATE_COMMIT;
    if (!commit || request.headers.get("Gate-Commit") !== commit) return Response.json({ result: "updating" }, { status: 503 });
    const db = openDurableDatabase(this.state.storage, OWNER, "Attack check");
    db.all("CREATE TABLE IF NOT EXISTS attack_results (checked_at INTEGER NOT NULL, results_json TEXT NOT NULL)");
    const saved = () => db.all<{ checked_at: number; results_json: string }>("SELECT checked_at, results_json FROM attack_results")[0];
    if (!saved()) {
      db.all("INSERT INTO attack_results (checked_at, results_json) VALUES (?, ?)", Date.now(), JSON.stringify(runAttacks(db)));
    }
    const { checked_at, results_json } = saved();
    const results = JSON.parse(results_json) as ReturnType<typeof runAttacks>;
    const good = results.every((r) => r.refused);
    const answer = {
      result: good ? "every attack was refused" : "AN ATTACK WAS NOT REFUSED. Do not trust this gate",
      commit,
      checked_at: new Date(checked_at).toISOString(),
      attacks: Object.fromEntries(results.map((r) => [r.name, r.refused ? "refused" : "NOT REFUSED"])),
      not_checked: "Someone with direct access to the database can still approve a request, and can overwrite rows, audit events included, with INSERT OR REPLACE. This is a known gap (ADR 0008).",
    };
    return new Response(JSON.stringify(answer, null, 2), { status: good ? 200 : 500, headers: { "Content-Type": "application/json" } });
  }
}
