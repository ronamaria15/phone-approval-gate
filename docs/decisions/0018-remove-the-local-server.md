# 0018: The Worker is the only gate, and the local server is removed

- **Status:** Accepted when the owner merges this. ADR 0019 removes the executor (point 2).
- **Date:** 2026-12-28
- **Replaces:** the storage in a SQLite file (points 1 and 5 of ADR 0003), the executor that opens that file (point 2 of ADR 0004), and the second adapter in ADR 0005

## Context

The project began as a server on one computer. An agent spoke to it over stdio, and it kept its data in a SQLite file. The Worker on Cloudflare has done this work since 2026-12-26. Since ADR 0017 the local server could take requests, but nobody could approve one through it.

It still had a cost. There were two ways to open a database, two lists of schema changes, and two tables of settings. The README described a server that could not do its job.

On 2026-12-28 the owner decided to remove what the live gate does not use.

## Decision

1. **The Worker, with its Durable Object, is the only gate.** The local server, its webhook, the SQLite file adapter, and the settings `WEBHOOK_PORT` and `DB_PATH` are gone.
2. **The executor always asks the gate at `GATE_URL`.** Without that address it refuses. Before, it opened a file on the same computer.
3. **No shipped migration changes, not by one letter.** Versions 3 to 6 stay in `src/migrations.ts`, and the first one, which makes version 2, stays in `src/durable-db.ts`. The live database has run this text. What only the SQLite file ran (versions 1 and 2 in `src/db.ts`) is gone, because no Durable Object ever ran it.
4. **The upgrade tests start from copies of the SQL, taken from the merges that shipped it** (`src/test/shipped-schema.ts`). They used to take a new database and remove what later versions add. That uses today's text for both sides, so it cannot notice that a shipped text was edited. Now real Durable Objects start as versions 2, 3, 4, 5, and 6, with data in them. Each must end with the same schema as a new one, letter by letter, and with its data. A second test compares every statement that opening a database runs.
5. **All tests of the rules run on real Durable Objects in the simulator.** There is no test database of another kind, so a rule cannot pass in a test and fail on Cloudflare for that reason.
6. **The small interface in `src/database.ts` stays.** The store uses it on Cloudflare, it keeps the rules apart from the host, and it makes the next section possible.

## Hosting it somewhere else

The owner once asked that the gate could move, for example to Render (ADR 0005). That is still possible. Someone who wants it has to write and keep:

1. **Storage.** An object with the two parts of `DurableStorage` in `src/durable-db.ts`: `sql.exec` and `transactionSync`. For a SQLite file with Node's `node:sqlite`, that is about 20 lines:
   - Foreign keys must be on. A transaction is `BEGIN IMMEDIATE`, then `COMMIT` or `ROLLBACK`.
   - `prepare` runs only the first statement of a text, so a migration, which has several, needs `db.exec`.
   - The migrations in this repository then run unchanged.
2. **A small web server.** It turns each request into a `Request`, calls `fetch` of the Worker in `src/worker.ts`, and sends back the `Response`.
   - `env` holds the settings, and `GATE` and `ATTACK_CHECK`, each with `idFromName` and `get`. They must always give the same object for the same name, and each name needs a database of its own.
   - The address in the `Request` must say truthfully whether the caller used HTTPS, because the gate refuses anything else.
   - `waitUntil` must keep the process running until the work is done, or a merge can be cut off.
3. **What Cloudflare does today.** Only one process may use the database. The disk must survive a restart, or the audit log is lost, which breaks rule 4. HTTPS, secrets, backups, a deploy that runs the tests first, and a way back to the older version are needed too. Check the prices again: those in ADR 0005 are from 2026-12-25.
4. **Tests on that storage.** The store cases, the upgrades, and the attack check must pass there too.

Tried once while writing this, and not kept: with such an adapter, the Worker's code ran in plain Node with a database in memory. `/health` said `ok`, `/attack-check` said that every attack was refused, and an agent's request was saved. The web server, a file on a disk, alerts, and merging were not tried. The old adapter is `src/db.ts` in commit `f10e4c2`.

A move would also need the data copied. Nobody has designed that.

## Going back to an older version

The database does not change, so Rollback in Cloudflare works as in ADR 0008. An `approvals.db` file on someone's computer is not read any more, and nothing deletes it.

## Consequences

- An agent must be able to reach the gate over HTTPS. There is no way to use it without the internet.
- To try a change, use the tests. They run the whole gate in Cloudflare's simulator, without an account.
- Nothing in this repository needs `node:sqlite` now. Node must still be 22.19 or later, for that simulator.

## Alternatives considered

- **Keeping the SQLite file adapter in case the gate moves.** Rejected: code that nothing uses still has to be tested and explained, and it is short enough to write again.
- **Keeping a SQLite database in memory only for tests.** Not needed: the tests on Durable Objects are as fast.
- **Removing the interface as well.** Rejected: it is nine lines, and without it the rules would be tied to Cloudflare.
- **Joining the old migrations into one.** Rejected: a database that stopped at an older version could no longer be upgraded.
