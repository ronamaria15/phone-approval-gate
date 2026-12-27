import { after, test } from "node:test";
import assert from "node:assert/strict";
import { openDatabase } from "../db.js";
import { fresh, OWNER } from "./helpers.js";
import { simulate } from "./simulator.js";
import { storeCases } from "./store-cases.js";

const { mf, callObject } = simulate("test");
after(() => mf.dispose());

for (const [name, run] of storeCases) {
  test(`SQLite file: ${name}`, () => run(fresh));

  // Each case gets its own object, so it starts with an empty database.
  test(`Durable Object: ${name}`, async () => {
    const res = await callObject("/test/case", name, name);
    assert.equal(await res.text(), "passed");
  });
}

test("both databases have the same tables, triggers, and version", async () => {
  // Compares the full SQL, so a missing CHECK, UNIQUE, or REFERENCES also
  // fails. Spacing and comments may differ. Names starting with sqlite_ and
  // _cf_ belong to SQLite and Cloudflare.
  const query = "SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name";
  type Item = { type: string; name: string; tbl_name: string; sql: string | null };
  const schema = (rows: Item[]) => rows
    .filter((r) => !/^(sqlite_|_cf_)/.test(r.name))
    .map((r) => ({ ...r, sql: r.sql?.replace(/--.*$/gm, "").replace(/\s+/g, " ").replace(/ ?([(),;]) ?/g, "$1").trim() }));

  const file = openDatabase(":memory:", OWNER, "Owner");
  const durable = async (sql: string) => (await callObject("/test/sql", sql, "schema")).json() as Promise<any[]>;
  const inFile = schema(file.prepare(query).all() as unknown as Item[]);
  const inObject = schema(await durable(query));

  assert.deepEqual(inFile.map((r) => r.name), [
    "events_merge", "events_refused", "events", "phone_setups", "push_key", "refusals", "requests", "users",
    "events_no_delete", "events_no_update", "phone_setups_never_changed", "phone_setups_never_deleted", "phone_setups_only_added",
    "push_key_made_once", "push_key_never_changed", "push_key_never_deleted", "refusals_never_deleted", "refusals_never_replaced", "refusals_only_go_up", "requests_consumed_once", "requests_decided_is_final",
  ]);
  // The version is the one planned difference: Cloudflare refuses user_version.
  assert.deepEqual(inObject.filter((r) => r.name !== "schema_version"), inFile);
  const { user_version } = file.prepare("PRAGMA user_version").get() as { user_version: number };
  assert.deepEqual(await durable("SELECT version FROM schema_version"), [{ version: user_version }]);
});

test("a version 2 Durable Object upgrades in place and keeps its history", async () => {
  const sql = async (query: string) => (await callObject("/test/sql", query, "upgrade")).json();
  const { id } = await (await callObject("/test/create", JSON.stringify({ type: "t", target: "t", params: {}, summary: "s" }), "upgrade")).json() as { id: string };
  // Versions 3 to 6 only add these, so without them the object is as version 2 left it.
  for (const table of ["refusals", "phone_setups", "push_key"]) await sql(`DROP TABLE ${table}`);
  for (const index of ["events_refused", "events_merge"]) await sql(`DROP INDEX ${index}`);
  await sql("UPDATE schema_version SET version = 2");
  assert.deepEqual(await sql("SELECT * FROM refusals"), []); // opening it again upgrades it
  assert.deepEqual(await sql("SELECT version FROM schema_version"), [{ version: 6 }]);
  assert.deepEqual(await sql("SELECT request_id, event FROM events"), [{ request_id: id, event: "requested" }]);
  assert.deepEqual(await sql("SELECT name FROM sqlite_master WHERE name LIKE 'refusals_%' ORDER BY name"),
    [{ name: "refusals_never_deleted" }, { name: "refusals_never_replaced" }, { name: "refusals_only_go_up" }]);
});

test("a version 3 Durable Object upgrades in place and keeps its history", async () => {
  const sql = async (query: string) => (await callObject("/test/sql", query, "upgrade-3")).json();
  const { id } = await (await callObject("/test/create", JSON.stringify({ type: "t", target: "t", params: {}, summary: "s" }), "upgrade-3")).json() as { id: string };
  await sql(`INSERT INTO events (request_id, event, detail_json, at) VALUES ('${id}', 'refused', '{"reason":"expired"}', 5)`);
  await sql("INSERT INTO refusals VALUES ('2026-12-25', 'spend', 'not_found', 1, 7, 7)");
  // Versions 4 to 6 only add these, so without them the object is as version 3 left it.
  for (const table of ["phone_setups", "push_key"]) await sql(`DROP TABLE ${table}`);
  for (const index of ["events_refused", "events_merge"]) await sql(`DROP INDEX ${index}`);
  await sql("UPDATE schema_version SET version = 3");
  assert.deepEqual(await sql("SELECT request_id, event FROM events INDEXED BY events_refused WHERE event IN ('refused', 'rejected')"), [{ request_id: id, event: "refused" }]);
  assert.deepEqual(await sql("SELECT version FROM schema_version"), [{ version: 6 }]);
  assert.deepEqual(await sql("SELECT event FROM events ORDER BY seq"), [{ event: "requested" }, { event: "refused" }]);
  assert.deepEqual(await sql("SELECT reason, count FROM refusals"), [{ reason: "not_found", count: 1 }]);
});

test("a version 4 Durable Object upgrades in place and keeps its history", async () => {
  const sql = async (query: string) => (await callObject("/test/sql", query, "upgrade-4")).json();
  const { id } = await (await callObject("/test/create", JSON.stringify({ type: "t", target: "t", params: {}, summary: "s" }), "upgrade-4")).json() as { id: string };
  await sql("INSERT INTO refusals VALUES ('2026-12-26', 'trial', 'wrong_credential', 1, 7, 7)");
  // Versions 5 and 6 only add these, so without them the object is as version 4 left it.
  for (const table of ["phone_setups", "push_key"]) await sql(`DROP TABLE ${table}`);
  await sql("DROP INDEX events_merge");
  await sql("UPDATE schema_version SET version = 4");
  assert.deepEqual(await sql("SELECT * FROM phone_setups"), []);
  assert.deepEqual(await sql("SELECT version FROM schema_version"), [{ version: 6 }]);
  assert.deepEqual(await sql("SELECT request_id, event FROM events"), [{ request_id: id, event: "requested" }]);
  assert.deepEqual(await sql("SELECT place, count FROM refusals"), [{ place: "trial", count: 1 }]);
  assert.equal((await sql("SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name IN ('phone_setups', 'push_key')") as unknown[]).length, 6);
});

test("a version 5 Durable Object upgrades in place and keeps its history and its phone", async () => {
  const sql = async (query: string) => (await callObject("/test/sql", query, "upgrade-5")).json();
  const { id } = await (await callObject("/test/create", JSON.stringify({ type: "t", target: "t", params: {}, summary: "s" }), "upgrade-5")).json() as { id: string };
  await sql("INSERT INTO phone_setups VALUES (1, 'phone', 'e', 'p', 'a', 'seal', 7)");
  await sql("INSERT INTO push_key VALUES ('public', 'private', 7)");
  // Version 6 only adds this index, so without it the object is as version 5 left it.
  await sql("DROP INDEX events_merge");
  await sql("UPDATE schema_version SET version = 5");
  assert.deepEqual(await sql("SELECT name FROM sqlite_master WHERE name = 'events_merge'"), [{ name: "events_merge" }]);
  assert.deepEqual(await sql("SELECT version FROM schema_version"), [{ version: 6 }]);
  assert.deepEqual(await sql("SELECT request_id, event FROM events"), [{ request_id: id, event: "requested" }]);
  assert.deepEqual(await sql("SELECT id, endpoint, seal FROM phone_setups"), [{ id: "phone", endpoint: "e", seal: "seal" }]);
  assert.deepEqual(await sql("SELECT private_key FROM push_key"), [{ private_key: "private" }]);
});
