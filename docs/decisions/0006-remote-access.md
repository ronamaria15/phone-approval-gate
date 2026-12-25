# 0006: Remote access with two credentials, and a count of refused callers

- **Status:** Accepted
- **Date:** 2026-12-25

## Context

ADR 0005 puts the gate on Cloudflare. The agent and the executor are then on other machines, so they reach the gate over the internet. That raises questions a local gate did not have: who is calling, where a stranger's attempt is recorded, and what an executor does when the gate does not answer clearly.

## Decision

### Who may do what

1. **Two credentials, each good for one address.** `REQUEST_CREDENTIAL` opens `/mcp` (ask and check). `SPEND_CREDENTIAL` opens `/spend`. Neither can approve: only a link signed with `WEBHOOK_SECRET` can, and no caller ever sees one.
2. **They are sent as `Authorization: Bearer <credential>`.** A Claude custom connector can send this as a fixed header ([connector guide](https://claude.com/docs/connectors/custom/remote-mcp), read 2026-12-25). A credential in the address is ignored, because addresses end up in logs.
3. **The Durable Object checks the credential**, before it reads the body. It already holds the log, so checking and logging happen in one place.
4. **The gate refuses everything if its settings are unsafe.** Each secret must have at least 32 characters and no spaces, and all must differ. If the request credential were also the signing key, the agent could approve its own requests. The ntfy topic counts as a secret, because its messages contain working Approve links.
5. **`PUBLIC_BASE_URL` is a setting, not read from the request**, so signed links only ever point to the address the owner chose.

### Spending from another machine

6. **A spend returns the approved action in the same answer.** The executor hashes that action and compares it with the hash it asked for. It runs only what the owner approved.
7. **Anything unclear means no.** An error, a redirect, 15 seconds without a full answer, or an unexpected status or shape all mean nothing runs. The executor never tries again by itself. A lost answer may have used up the approval, so the owner is asked again.
8. **The approved command does not get `SPEND_CREDENTIAL`** in its environment.

### Where a stranger's attempt is logged

9. **A new table, `refusals`, counts them**: one row per day, place, and reason, with the number of attempts and the first and last time. Every attempt is counted. The reasons are fixed words chosen by the gate, so nothing a stranger sends is stored. That is at most eight new rows a day, however many attempts there are.
10. **The count can only go up by one, and a row cannot be deleted.** Triggers enforce this, as they do for the audit log.
11. **The audit log `events` is unchanged.** It is still append-only, and every event still belongs to a real request. A refused spend of a real request goes there, as before.

This is schema version 3, written once in `src/migrations.ts` for both databases, as ADR 0005 planned.

**Why a count is not a weaker rule 4.** A log with one row per attempt must either grow without limit or stop recording at some point. The first lets a stranger fill the database, and the second hides what comes after. A count does neither. What it gives up is the exact time of each attempt between the first and the last.

### The MCP library

12. **Stay on version 1 of the MCP SDK** (1.32.3, the newest version 1 on npm on 2026-12-25). It includes a web transport whose documentation names Cloudflare Workers, and our tests run it in Cloudflare's runtime. Both the local server and the Worker use the same tools from `src/mcp.ts`.
13. **No sessions and no open streams.** Each call is one request and one JSON answer, because all state is in the database.
14. **The Worker is bundled with `esbuild`** into `dist/bundled/worker.js`, because the SDK is many files. `esbuild` is also what Cloudflare's `wrangler` uses ([wrangler configuration](https://developers.cloudflare.com/workers/wrangler/configuration/), read on GitHub 2026-12-25). The tests run the bundled file.

## Consequences

- **Task 2.5** must deploy `dist/bundled/worker.js` as it is (`no_bundle` in `wrangler`), so what was tested is what runs. A deploy replaces plain variables that were set in the dashboard, unless `keep_vars` is on (same page, checked 2026-12-25). So it must set `keep_vars`, or `PUBLIC_BASE_URL` would vanish and the gate would refuse everything.
- **A flood can still use up the free daily allowance.** Each refused call costs one request and at least one row written. That stops the gate, which is safe, and storage stays small either way. Task 2.4 reduces it.
- **An action with no command is spent and then refused** by our remote executor. The gate cannot refuse it first, because the merge in task 3.1 will spend an action that has no command.
- In the local simulator a call to `/mcp` took about 5 ms in total, including the test's own overhead, against a limit of 10 ms of processing. The live service has not been measured.
- An error while sending a notification is logged by its type only. Its message could contain the ntfy token.

## Alternatives considered

- **`createMcpHandler` with version 2 of the MCP SDK**, which ADR 0005 expected ([handler docs](https://developers.cloudflare.com/agents/model-context-protocol/apis/handler-api/), read on GitHub 2026-12-25). Not chosen: it adds the `agents` package and moves the working local server to a new SDK, with no benefit for two simple tools.
- **Writing the MCP protocol by hand.** Rejected: less to install, but more to get wrong.
- **Letting `events` hold rows without a request.** Rejected: SQLite would need the audit log to be copied into a new table, and strangers could then fill it.
- **Recording only the first few attempts each day.** Rejected: it hides everything after the limit.
- **Only writing to Cloudflare's console.** Rejected: those logs are not kept with the gate's data.
- **One credential for everything.** Rejected: the agent could then spend an approval without the executor.
- **OAuth.** Rejected for now: there is one owner, one agent, and one executor, and a fixed header is enough.
