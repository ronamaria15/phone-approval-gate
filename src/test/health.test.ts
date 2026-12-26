import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { ATTACKS, runAttacks } from "../attack-check.js";
import { openDatabase, sqliteFile } from "../db.js";
import { checkHealth } from "../health-check.js";
import { COMMIT, CONFIG, simulate, type Options } from "./simulator.js";

const GATE = "https://gate.example";
const names = ATTACKS.map((attack) => attack.name);

function start(t: TestContext, worker: "test" | "deployed", options: Options = {}) {
  const { mf, callObject, logs } = simulate(worker, options);
  t.after(() => mf.dispose());
  const get = async (path: string, method = "GET") => {
    const res = await mf.dispatchFetch(`${GATE}${path}`, { method });
    const text = await res.text();
    return { status: res.status, text, json: () => JSON.parse(text), headers: JSON.stringify([...res.headers]) };
  };
  return { mf, get, logs, sql: async (query: string) => (await callObject("/test/sql", query)).json() as Promise<any[]> };
}

function folder(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "health-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const without = (name: string) => Object.fromEntries(Object.entries(CONFIG).filter(([key]) => key !== name));

// The health answer.

test("the health answer names the version, and reveals no secret, setting, or topic", async (t) => {
  const { get } = start(t, "deployed");
  const good = await get("/health");
  assert.deepEqual([good.status, good.json()], [200, { status: "ok", commit: COMMIT }]);

  // Without a secret the new version still says which one it is.
  const logs: string[] = [];
  for (const name of ["WEBHOOK_SECRET", "REQUEST_CREDENTIAL", "SPEND_CREDENTIAL", "NTFY_TOPIC", "PUBLIC_BASE_URL"]) {
    const bad = start(t, "deployed", { bindings: without(name) });
    const answer = await bad.get("/health");
    assert.deepEqual([answer.status, answer.json()], [503, { status: "not configured", commit: COMMIT }], name);
    assert.match(bad.logs.join(), new RegExp(name)); // only the log says which
    logs.push(...bad.logs, answer.headers);
  }
  const said = good.text + good.headers + logs.join();
  for (const value of Object.values(CONFIG)) assert.ok(value.length < 32 || !said.includes(value), value);
});

test("a gate whose database does not open is not healthy", async (t) => {
  const dataDir = folder(t);
  const before = start(t, "test", { dataDir });
  await before.sql("UPDATE schema_version SET version = 2"); // the next start repeats an upgrade, which fails
  await before.mf.dispose();
  const { get } = start(t, "test", { dataDir });
  const answer = await get("/health");
  assert.deepEqual([answer.status, answer.json()], [503, { status: "the gate's database did not open", commit: COMMIT }]);
});

test("asking for health many times writes nothing, and only GET is answered", async (t) => {
  const { get, sql } = start(t, "test");
  const everything = async () => [await sql("SELECT * FROM events"), await sql("SELECT * FROM refusals"), await sql("SELECT * FROM users")];
  const before = await everything();
  for (let i = 0; i < 150; i++) assert.equal((await get("/health")).status, 200);
  assert.deepEqual(await everything(), before);
  for (const path of ["/health", "/attack-check"]) assert.equal((await get(path, "POST")).status, 404, path);
});

// The database attacks.

test("the deployed Worker refuses every database attack, even before it has any secrets", async (t) => {
  const { get } = start(t, "deployed", { bindings: {} });
  const { status, json } = await get("/attack-check");
  const { checked_at, not_checked, ...rest } = json();
  assert.deepEqual([status, rest], [200, {
    result: "every attack was refused", commit: COMMIT, attacks: Object.fromEntries(names.map((name) => [name, "refused"])),
  }]);
  assert.ok(Math.abs(Date.parse(checked_at) - Date.now()) < 60_000);
  // It says what it does not prove.
  assert.match(not_checked, /INSERT OR REPLACE/);
});

test("the attack check never touches the real gate, whatever the caller sends", async (t) => {
  const { mf, get, sql } = start(t, "test");
  await sql("INSERT INTO requests (id, action_type, target, params_json, summary, hash, status, created_at, expires_at) VALUES ('real', 't', 't', '{}', 's', 'h', 'pending', 1, 9e15)");
  await sql("INSERT INTO events (request_id, event, at) VALUES ('real', 'requested', 1)");
  const everything = async () => Promise.all(["requests", "events", "refusals", "users"].map((table) => sql(`SELECT * FROM ${table}`)));
  const before = await everything();
  const attack = "?object=gate&name=gate&commit=gate&sql=DELETE%20FROM%20events";
  const res = await mf.dispatchFetch(`${GATE}/attack-check${attack}`, { headers: { "X-Object": "gate", Authorization: `Bearer ${CONFIG.REQUEST_CREDENTIAL}` } });
  assert.equal(res.status, 200);
  assert.deepEqual(await everything(), before);
  assert.deepEqual(await sql("SELECT name FROM sqlite_master WHERE name LIKE 'attack%'"), []);
  // Nor can it be reached through the addresses of the real gate.
  assert.equal((await get("/attack-check/")).status, 404);
});

test("the attacks run once a day for each version, however often anyone asks", async (t) => {
  const dataDir = folder(t);
  const first = start(t, "deployed", { dataDir });
  const answers = await Promise.all(Array.from({ length: 20 }, () => first.get("/attack-check")));
  await first.mf.dispose();
  const again = start(t, "deployed", { dataDir }); // even across a restart
  answers.push(await again.get("/attack-check"));
  // A test that runs over midnight UTC would see two days.
  assert.equal(new Set(answers.map((a) => a.json().checked_at)).size, 1);
});

test("the attack check reports each protection that is missing", () => {
  const fresh = () => sqliteFile(openDatabase(":memory:", "attack-check", "Attack check"));
  assert.ok(runAttacks(fresh()).every((r) => r.refused));
  const missing: [string, string[]][] = [
    ["events_no_update", ["change an audit event"]],
    ["events_no_delete", ["delete an audit event"]],
    ["requests_decided_is_final", ["turn a denial into an approval", "return a used approval to waiting"]],
    ["requests_consumed_once", ["mark a used approval as unused", "use an approval again by direct change"]],
    ["refusals_only_go_up", ["lower a refusal count"]],
    ["refusals_never_deleted", ["delete a refusal count"]],
    ["refusals_never_replaced", ["replace a refusal count"]],
  ];
  for (const [trigger, expected] of missing) {
    const db = fresh();
    db.all(`DROP TRIGGER ${trigger}`);
    const open = runAttacks(db).filter((r) => !r.refused).map((r) => r.name);
    for (const name of expected) assert.ok(open.includes(name), `${trigger}: ${name} in ${open}`);
  }
  // Foreign keys and transactions that do not work are noticed too.
  const db = fresh();
  db.all("PRAGMA foreign_keys = OFF");
  assert.deepEqual(runAttacks(db).filter((r) => !r.refused).map((r) => r.name), ["log an event for a request that does not exist"]);
  const loose = fresh();
  const noUndo = { all: loose.all.bind(loose), transaction: <T>(work: () => T) => work() };
  assert.deepEqual(runAttacks(noUndo).filter((r) => !r.refused).map((r) => r.name), ["save a decision without its log entry"]);
});

// The program that asks after each merge.

test("the health check passes the deployed Worker, with a name that Cloudflare lets through", async (t) => {
  const { mf } = start(t, "deployed");
  const agents: string[] = [];
  const fetchImpl = ((url: string, init: RequestInit) => {
    agents.push(new Headers(init.headers).get("User-Agent") ?? "");
    return mf.dispatchFetch(url, init as never);
  }) as never;
  assert.deepEqual(await checkHealth({ gateUrl: GATE, commit: COMMIT, fetchImpl }), { ok: true, message: `healthy: ${COMMIT} is answering, and it refused all ${names.length} database attacks` });
  assert.deepEqual(agents, Array(2).fill("phone-agent-gate-health-check/1.0"));

  const bad = start(t, "deployed", { bindings: without("WEBHOOK_SECRET") });
  const outcome = await checkHealth({ gateUrl: GATE, commit: COMMIT, fetchImpl: bad.mf.dispatchFetch as never });
  assert.equal(outcome.ok, false);
  assert.match(outcome.message, /setting is missing/);
});

test("anything but the new version, healthy and complete, fails the health check", async (t) => {
  const health = { status: "ok", commit: COMMIT };
  const attacks = { commit: COMMIT, attacks: Object.fromEntries(names.map((name) => [name, "refused"])) };
  const ask = (answers: (path: string, turn: number) => Response | Promise<Response>) => {
    let turn = 0;
    return checkHealth({
      gateUrl: GATE, commit: COMMIT, waitMs: 60, pauseMs: 10,
      fetchImpl: (async (url: string) => answers(new URL(url).pathname, turn++)) as never,
    });
  };
  const steady = (h: unknown, a: unknown = attacks) => (path: string) => Response.json(path === "/health" ? h : a);

  assert.equal((await ask(steady(health))).ok, true);
  // The old version answers for a while, then the new one.
  assert.equal((await ask((path, turn) => steady(turn < 2 ? { ...health, commit: "a".repeat(40) } : health)(path))).ok, true);

  const { [names[0]]: _, ...fewer } = attacks.attacks;
  const cases: [string, Parameters<typeof ask>[0], RegExp][] = [
    ["the old version never goes away", steady({ ...health, commit: "a".repeat(40) }), /new version is not answering/],
    ["the version is unknown", steady({ status: "ok", commit: "unknown" }), /new version is not answering/],
    ["half of it is still the old version", steady({ status: "updating", commit: COMMIT }), /updating/],
    ["the database did not open", steady({ status: "the gate's database did not open", commit: COMMIT }), /database did not open/],
    ["the gate cannot be reached", () => { throw new Error("offline"); }, /did not answer/],
    ["an error page", () => new Response("<h1>error 1010</h1>", { status: 403 }), /status 403/],
    ["an attack got through", steady(health, { ...attacks, attacks: { ...attacks.attacks, [names[0]]: "NOT REFUSED" } }), /attack.*change an audit event/],
    ["an attack was left out", steady(health, { ...attacks, attacks: fewer }), /attack.*change an audit event/],
    ["the attacks ran on another version", steady(health, { ...attacks, commit: "a".repeat(40) }), /attack check/],
  ];
  for (const [name, answers, message] of cases) {
    const outcome = await ask(answers);
    assert.equal(outcome.ok, false, name);
    assert.match(outcome.message, message, name);
  }
  // Text from the address cannot start a new line in the log.
  assert.doesNotMatch((await ask(steady({ status: "x\n::error::y", commit: COMMIT }))).message, /\n/);
});

test("a failed health check fails the run and says why", () => {
  // No address is set yet, which must be a failure and not a silent pass.
  const { status, stdout } = spawnSync(process.execPath, [fileURLToPath(new URL("../health-check.js", import.meta.url))],
    { encoding: "utf8", env: { GATE_URL: "", GATE_COMMIT: COMMIT } });
  assert.equal(status, 1);
  assert.match(stdout, /^::error::Health check failed: GATE_URL must be an address/);
});
