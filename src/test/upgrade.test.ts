import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDurableDatabase, type DurableStorage } from "../durable-db.js";
import { pressHeader } from "./phone.js";
import { SHIPPED } from "./shipped-schema.js";
import { CONFIG, simulate } from "./simulator.js";

// The live gate has a real log and a real phone, and every deploy opens them.
// These tests start from what each version left behind, never from today's code.

const VERSIONS = Object.keys(SHIPPED).map(Number);
const NEWEST = Math.max(...VERSIONS);
const upTo = (version: number) => VERSIONS.filter((v) => v <= version);

// What the gate saved in each version. The hashes and the seal are copies too,
// made with the secrets in simulator.ts, so a change to how they are made fails.
const COMMAND = "26d71370fe7617c10c4ff1590ff50313158c10af54cdedfb7b831df988dd03d4";
const MERGE = "dc803313b8ab57b27d9c28d2569bfe45d5ec97559c8efa4ed9ad47773022823a";
const SEAL = "f40833c6b28bd7249a64b4e03eee39a40f79b4e2ee7a3e78fb93f1e39b3573db";
const later = Date.now() + 60 * 60_000;
const request = (id: string, status: string, decided: string, consumed = "NULL") =>
  `INSERT INTO requests VALUES ('${id}', 'run_command', 'server', '{"args":["hi"],"command":"echo"}', 'say hi', '${COMMAND}', 'key of ${id}', '${status}', 1, ${later}, ${decided}, ${consumed});
   INSERT INTO events (request_id, event, detail_json, at) VALUES ('${id}', 'requested', '{"type":"run_command"}', 1);`;
const DATA: Record<number, string> = {
  2: `INSERT INTO users VALUES ('owner', 'Owner', 1);
    ${request("approved", "approved", "2, 'phone', 'owner'")}
    ${request("spent", "approved", "2, 'phone', 'owner'", "3")}
    ${request("denied", "denied", "2, 'phone', 'owner'")}
    ${request("waiting", "pending", "NULL, NULL, NULL")}
    INSERT INTO events (request_id, actor_id, event, detail_json, at) VALUES ('approved', 'owner', 'decided', '{"decision":"approved","via":"phone"}', 2);`,
  3: "INSERT INTO refusals VALUES ('2026-12-25', 'spend', 'not_found', 1, 7, 7);",
  4: `INSERT INTO events (request_id, event, detail_json, at) VALUES ('denied', 'refused', '{"reason":"not_approved","covers_rest_of_day":true}', 4);`,
  5: `INSERT INTO phone_setups VALUES (1, 'phone1', 'https://fcm.googleapis.com/fcm/send/old', 'p', 'a', '${SEAL}', 7);
    INSERT INTO push_key VALUES ('public', 'private', 7);`,
  6: `INSERT INTO requests VALUES ('merged', 'merge_pr', 'o/r#1', '{"commit":"${"c".repeat(40)}"}', 'merge', '${MERGE}', NULL, 'approved', 1, ${later}, 2, 'phone', 'owner', 3);
    INSERT INTO requests VALUES ('merge-waits', 'merge_pr', 'o/r#1', '{"commit":"${"c".repeat(40)}"}', 'merge', '${MERGE}', NULL, 'pending', 1, ${later}, NULL, NULL, NULL, NULL);
    INSERT INTO events (request_id, event, detail_json, at) VALUES ('merged', 'merge_ready', '{"title":"t","files":1,"checks":["test"]}', 1), ('merged', 'merge_ended', '{"result":"merged"}', 4),
      ('merge-waits', 'merge_ready', '{"title":"t","files":1,"checks":["test"]}', 1);`,
};
// How a version was written down, the same way since version 2.
const VERSION_TABLE = "CREATE TABLE IF NOT EXISTS schema_version (version INTEGER NOT NULL)";
const setVersion = (version: number) => `UPDATE schema_version SET version = ${version}`;
const leftBy = (version: number) => [VERSION_TABLE, ...upTo(version).flatMap((v) => [SHIPPED[v], ...(v > 2 ? [setVersion(v)] : []), DATA[v]])].join(";\n");

test("every version of a Durable Object upgrades to the schema of a new one, and keeps its data", { timeout: 60_000 }, async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), "upgrade-test-"));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const before: Record<number, Record<string, unknown[]>> = {};
  const old = simulate("test", { dataDir });
  try {
    for (const version of VERSIONS) {
      const res = await old.callObject("/test/old", leftBy(version), `from ${version}`);
      assert.equal(res.status, 200, `version ${version}`);
      before[version] = await res.json() as Record<string, unknown[]>;
    }
  } finally {
    await old.mf.dispose();
  }

  // Starting again is what a deploy does: the gate itself opens each object.
  const { mf, callObject } = simulate("test", { dataDir });
  t.after(() => mf.dispose());
  const sql = async (query: string, object: string) => (await callObject("/test/sql", query, object)).json() as Promise<any[]>;
  // The full text of every table, index, and trigger, spaces and comments too.
  const schema = (object: string) => sql("SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite%' AND name NOT LIKE '%cf%' ORDER BY type, name", object);
  const fresh = await schema("new");
  assert.deepEqual([fresh.filter((item) => item.type === "table").length, fresh.filter((item) => item.type === "trigger").length], [7, 13]);
  assert.deepEqual(await sql("SELECT id, display_name FROM users", "new"), [{ id: "owner", display_name: "Owner" }]);

  for (const version of VERSIONS) await t.test(`from version ${version}`, async () => {
    const object = `from ${version}`;
    assert.equal(before[version].requests.length, version < 6 ? 4 : 6);
    assert.deepEqual(before[version].schema_version, [{ version }]);
    assert.deepEqual(await schema(object), fresh);
    assert.deepEqual(await sql("SELECT version FROM schema_version", object), [{ version: NEWEST }]);
    for (const [table, rows] of Object.entries(before[version])) {
      if (table !== "schema_version") assert.deepEqual(await sql(`SELECT * FROM ${table}`, object), rows, table);
    }

    // The old data is still there to read, but nothing is approved from it.
    const check = async (id: string, hash = COMMAND) => {
      const res = await callObject("/mcp", JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "check_approval", arguments: { request_id: id, hash } } }), object,
        { Authorization: `Bearer ${CONFIG.REQUEST_CREDENTIAL}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream" });
      return JSON.parse((await res.json() as any).result.content[0].text) as { result: string; merge?: unknown };
    };
    for (const [id, result] of [["approved", "refused"], ["spent", "refused"], ["denied", "denied"], ["waiting", "pending"]]) assert.equal((await check(id)).result, result, id);
    // The phone that was set up in version 5 answers without a new setup.
    const press = async (id: string, decision: "approved" | "denied") => (await callObject("/decide", "", object, pressHeader({ id, expiresAt: later }, "phone1", decision))).text();
    const inactive = "this phone setup is not active";
    assert.equal(await press("waiting", "approved"), version < 5 ? inactive : "the gate only merges, so this request cannot be approved");
    assert.equal(await press("waiting", "denied"), version < 5 ? inactive : "recorded: denied");
    if (version < 6) return;
    assert.deepEqual(await check("merged", MERGE), { result: "approved", merge: { result: "merged" } });
    // A merge that waited goes on. Here it stops, because merging is not set up.
    assert.match(await press("merge-waits", "approved"), /^recorded: approved\nNOT merged: merging is not set up/);
  });
});

// Two databases can end the same although a shipped text changed, for example
// one that only moves data. So this compares what is run, letter by letter.
test("opening a database runs exactly the SQL that shipped", () => {
  for (const from of [0, ...VERSIONS]) {
    let version = from;
    const ran: string[] = [];
    const storage: DurableStorage = {
      transactionSync: (work) => work(),
      sql: { exec(sql) {
        ran.push(sql);
        if (sql === SHIPPED[2]) version = 2;
        return { toArray: () => sql === "SELECT version FROM schema_version" && version > 0 ? [{ version }] : [] };
      } },
    };
    openDurableDatabase(storage, "owner", "Owner");
    const read = "SELECT version FROM schema_version";
    assert.deepEqual(ran, [
      VERSION_TABLE, read, ...(from === 0 ? [SHIPPED[2]] : []), read,
      ...VERSIONS.filter((v) => v > Math.max(from, 2)).flatMap((v) => [SHIPPED[v], setVersion(v)]),
      "INSERT OR IGNORE INTO users (id, display_name, created_at) VALUES (?, ?, ?)",
    ], `from version ${from}`);
  }
});
