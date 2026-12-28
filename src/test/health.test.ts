import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { ATTACKS } from "../attack-check.js";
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

test("the health answer names the version, and reveals no secret or setting", async (t) => {
  const { get } = start(t, "deployed");
  const good = await get("/health");
  assert.deepEqual([good.status, good.json()], [200, { status: "ok", commit: COMMIT }]);

  // It must be opened at the address that it gives Google as the sender (PUBLIC_BASE_URL).
  const moved = start(t, "deployed", { bindings: { ...CONFIG, PUBLIC_BASE_URL: "https://elsewhere.example" } });
  const elsewhere = await moved.get("/health");
  assert.deepEqual([elsewhere.status, elsewhere.json()], [503, { status: "not at its own address", commit: COMMIT }]);
  assert.match(moved.logs.join(), /PUBLIC_BASE_URL/);
  assert.doesNotMatch(moved.logs.join(), /elsewhere/);

  // Without a secret the new version still says which one it is.
  const logs: string[] = [];
  for (const name of ["WEBHOOK_SECRET", "REQUEST_CREDENTIAL", "OWNER_CREDENTIAL", "PUBLIC_BASE_URL"]) {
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
  assert.deepEqual([answer.status, answer.json()], [503, { status: "the gate's database is not working", commit: COMMIT }]);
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

// An attack that is left out would not be missed by the health check, because the
// list there is the same one.
test("there are 22 attacks", () => {
  assert.equal(new Set(names).size, 22);
  assert.deepEqual(names.filter((name) => name.startsWith("spend ")), ["spend an approval twice", "spend a request nobody approved", "spend an approval for a different action"]);
});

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

test("a result is never shown for a version that did not run the attacks", async (t) => {
  // For minutes after a deploy, the object that the new version asks can still
  // run the old code. Both starts use the same object and the same storage.
  const old = "a".repeat(40);
  const dataDir = folder(t);
  const name = `${COMMIT} ${new Date().toISOString().slice(0, 10)}`;
  const before = start(t, "deployed", { dataDir, bindings: { GATE_COMMIT: old } });
  const objects = await before.mf.getDurableObjectNamespace("ATTACK_CHECK");
  const early = await objects.get(objects.idFromName(name)).fetch("https://attack-check/", { headers: { "Gate-Commit": COMMIT } });
  const refusal = await early.text();
  await before.mf.dispose();

  const restarted = Date.now();
  const after = start(t, "deployed", { dataDir });
  const { status, json } = await after.get("/attack-check");
  assert.deepEqual([status, json().commit], [200, COMMIT]);
  assert.ok(Date.parse(json().checked_at) >= restarted, "the old version's result was shown as the new version's");
  assert.deepEqual([early.status, JSON.parse(refusal)], [503, { result: "updating" }]);
});

test("the attack check does not run for a version without a name", async (t) => {
  // Two such versions could not be told apart.
  const { get } = start(t, "deployed", { bindings: { GATE_COMMIT: "" } });
  const { status, json } = await get("/attack-check");
  assert.deepEqual([status, json()], [503, { result: "this version does not know its commit" }]);
  assert.equal((await get("/health")).json().commit, "unknown");
});

test("the attack check reports each protection that is missing", async (t) => {
  const { mf, callObject } = simulate("test");
  t.after(() => mf.dispose());
  // Weakens a new object, and returns the attacks that got through.
  const open = async (name: string, weaken = "", mode = "") => {
    if (weaken) assert.equal((await callObject("/test/sql", weaken, name)).status, 200, name);
    const results = await (await callObject("/test/attacks", mode, name)).json() as { name: string; refused: boolean }[];
    assert.deepEqual(results.map((r) => r.name), names);
    return results.filter((r) => !r.refused).map((r) => r.name);
  };
  assert.deepEqual(await open("complete"), []);
  const missing: [string, string[]][] = [
    ["events_no_update", ["change an audit event"]],
    ["events_no_delete", ["delete an audit event"]],
    ["requests_decided_is_final", ["turn a denial into an approval", "return a used approval to waiting"]],
    ["requests_consumed_once", ["mark a used approval as unused", "use an approval again by direct change"]],
    ["refusals_only_go_up", ["lower a refusal count"]],
    ["refusals_never_deleted", ["delete a refusal count"]],
    ["refusals_never_replaced", ["replace a refusal count"]],
    ["phone_setups_never_changed", ["change a phone setup"]],
    ["phone_setups_never_deleted", ["delete the newest phone setup, so the one before it counts again"]],
    ["phone_setups_only_added", ["replace a phone setup"]],
    ["push_key_never_changed", ["change the push key"]],
    ["push_key_never_deleted", ["delete the push key"]],
    ["push_key_made_once", ["replace the push key"]],
  ];
  for (const [trigger, expected] of missing) {
    const through = await open(trigger, `DROP TRIGGER ${trigger}`);
    for (const name of expected) assert.ok(through.includes(name), `${trigger}: ${name} in ${through}`);
  }
  // A missing foreign key and changes that are not undone are noticed too. In a
  // Durable Object, foreign keys cannot be switched off, so the table is made
  // again without them.
  const parts = await (await callObject("/test/sql", "SELECT sql FROM sqlite_master WHERE tbl_name = 'events' AND sql IS NOT NULL ORDER BY type = 'table' DESC", "no foreign keys")).json() as { sql: string }[];
  const loose = parts.map((part) => part.sql.replace(/ REFERENCES \w+\(id\)/g, "")).join(";\n");
  assert.deepEqual(await open("no foreign keys", `DROP TABLE events;\n${loose}`), ["log an event for a request that does not exist"]);
  assert.deepEqual(await open("no undo", "", "no undo"), ["save a decision without its log entry"]);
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

  // The owner began to set up merging, but a setting is missing.
  const partial = start(t, "deployed", { bindings: { ...CONFIG, GITHUB_APP_ID: "Iv1.abc" } });
  const off = await checkHealth({ gateUrl: GATE, commit: COMMIT, fetchImpl: partial.mf.dispatchFetch as never });
  assert.equal(off.ok, false);
  assert.match(off.message, /merging is off/);
});

// Whether the owner's table has a row that quotes a part of this message.
const setup = readFileSync(new URL("../../docs/SETUP.md", import.meta.url), "utf8");
const phrases = setup.split("## If the health check fails")[1].split("\n## ")[0].split("\n")
  .filter((line) => line.startsWith("| `")).flatMap((line) => [...line.split(" | ")[0].matchAll(/`([^`]+)`/g)].map((m) => m[1]));
const advised = (message: string) => phrases.some((phrase) => message.includes(phrase));

test("anything but the new version, healthy and complete, fails the health check", async (t) => {
  const health = { status: "ok", commit: COMMIT };
  const attacks = { result: "every attack was refused", commit: COMMIT, attacks: Object.fromEntries(names.map((name) => [name, "refused"])) };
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

  // An owner who never set up merging has no "merging" in the answer, as above.
  assert.equal((await ask(steady({ ...health, merging: "on" }))).ok, true);

  const { [names[0]]: _, ...fewer } = attacks.attacks;
  const cases: [string, Parameters<typeof ask>[0], RegExp][] = [
    ["the old version never goes away", steady({ ...health, commit: "a".repeat(40) }), /new version is not answering/],
    ["the version is unknown", steady({ status: "ok", commit: "unknown" }), /new version is not answering/],
    ["half of it is still the old version", steady({ status: "updating", commit: COMMIT }), /updating/],
    ["the database did not open", steady({ status: "the gate's database is not working", commit: COMMIT }), /database is not working/],
    ["it answers at the wrong address", steady({ status: "not at its own address", commit: COMMIT }), /PUBLIC_BASE_URL/],
    ["a setting is missing", steady({ status: "not configured", commit: COMMIT }), /a setting is missing or wrong/],
    ["the gate cannot be reached", () => { throw new Error("offline"); }, /did not answer/],
    ["an error page", () => new Response("<h1>error 1010</h1>", { status: 403 }), /status 403/],
    ["no Worker at the address", () => new Response("error 1042", { status: 404 }), /status 404/],
    ["too many requests", () => new Response("error 1027", { status: 429 }), /status 429/],
    ["the Worker failed", () => new Response("error 1101", { status: 500 }), /status 500/],
    ["the attack check cannot be reached", (path) => { if (path === "/health") return Response.json(health); throw new Error("offline"); }, /attack-check did not answer/],
    ["the test object still runs the old version", steady(health, { result: "updating" }), /attack check says "updating"/],
    ["the attacks could not run", steady(health, { result: "the attack check did not run" }), /attack check says "the attack check did not run"/],
    ["an attack got through", steady(health, { ...attacks, attacks: { ...attacks.attacks, [names[0]]: "NOT REFUSED" } }), /attack.*change an audit event/],
    ["an attack was left out", steady(health, { ...attacks, attacks: fewer }), /attack.*change an audit event/],
    ["merging is off", steady({ ...health, merging: "off, because a setting is missing or wrong" }), /merging is off/],
    ["merging says something unknown", steady({ ...health, merging: "perhaps" }), /merging is off/],
    ["merging is off, and an attack got through, which is worse", steady({ ...health, merging: "off" }, { ...attacks, attacks: fewer }), /do not trust this gate/],
    ["the attacks ran on another version", steady(health, { ...attacks, commit: "a".repeat(40) }), /attack check/],
  ];
  for (const [name, answers, message] of cases) {
    const outcome = await ask(answers);
    assert.equal(outcome.ok, false, name);
    assert.match(outcome.message, message, name);
    assert.ok(advised(outcome.message), `docs/SETUP.md has no row for: ${outcome.message}`);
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
  assert.ok(advised(stdout));
});
