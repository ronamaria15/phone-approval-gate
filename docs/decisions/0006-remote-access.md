# 0006: Remote access with two credentials, and a count of refused callers

- **Status:** Accepted. ADR 0007 changes how a flood is logged (points 10 and 12). ADR 0018 removes the local server (point 13). ADR 0019 removes `/spend`, its credential, and commands (points 1, and 6 to 9).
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

### What the owner sees

The gate now hands an approved action to an executor on another machine. So everything in that action must have been on the phone, or the approval would cover something the owner never saw. For example, a summary could name one commit while `params` named another.

- **The phone shows every field the executor receives, exactly:** type, target, params, and summary. Nothing is cut, and unusual characters are shown as escapes.
- **With a command, `params` may hold only `command` and `args`.** The phone shows the command in their place.
- **The agent's summary comes last, after "Agent says:".** It is exact too, but it is only the agent's claim. An executor should act on the other fields.
- **The gate refuses to create a request it cannot show in full.** The limit is 1000 characters, counted as shown, for the type, target, and command or params together, and 200 characters as written for the summary. The longest message then stays under ntfy's limit of 4096 bytes ([ntfy limits](https://docs.ntfy.sh/publish/#limitations), read on GitHub 2026-12-25). ntfy turns a longer message into an attachment.
- **The gate also refuses an action the database would change**, such as text with half of a two-part character. The phone and the executor both get the stored copy, so it must be what the agent asked for.

The price is that an accented letter or an emoji also appears as an escape, even in a harmless summary. A phone may also fold a long message, so open it in full before pressing Approve.

### Spending from another machine

6. **A spend returns the approved action in the same answer.** The executor hashes that action and compares it with the hash it asked for. It runs only what the owner approved.
7. **Anything unclear means no.** An error, a redirect, 15 seconds without a full answer, or an unexpected status or shape all mean nothing runs. The executor never tries again by itself. A lost answer may have used up the approval, so the owner is asked again.
8. **An executor that only runs commands says so**, with `command_only: true`. The gate then refuses an action with no command as `no_command`, logs it, and does not use up the approval, as ADR 0004 requires of the local executor. The merge in task 3.1 will not send this, because its action has no command.
9. **The approved command does not get `SPEND_CREDENTIAL`** in its environment.

### Where a stranger's attempt is logged

10. **A new table, `refusals`, counts them**: one row per day, place, and reason, with the number of attempts and the first and last time. The places and reasons are fixed words chosen by the gate, so nothing a stranger sends is stored. That is at most 21 new rows a day, however many attempts there are:

    | Place | Reasons |
    |---|---|
    | all three | `not_https`, `exposed_credential` (a working credential sent without HTTPS, so replace it) |
    | `mcp` and `spend` | `missing_credential`, `wrong_credential`, `other_credential`, `wrong_method`, `not_found` |
    | `mcp` | `not_created` (the gate would not create the request) |
    | `spend` | `bad_request` |
    | `decide` | `unknown_decision`, `invalid_signature`, `unknown_request` |

11. **The count can only go up by one, and a row cannot be deleted or replaced.** Triggers enforce this. One of them covers `INSERT OR REPLACE`, which does not fire the update and delete triggers.
12. **The audit log `events` is unchanged.** It is still append-only, and every event still belongs to a real request. A refused spend of a real request goes there, as before.

**What is not counted**, because no credential, decision, or approval was refused:

- An address the gate does not have, and opening a `/decide` link instead of pressing its button. Both get a 404.
- A call with the right credential that the MCP library itself rejects, such as a misspelled tool name.
- Anything sent while the settings are unsafe. The gate does not open its database then, so only Cloudflare's console shows it.

MCP clients normally try a `GET` when they connect, so some `wrong_method` at `mcp` is expected.

This is schema version 3, written once in `src/migrations.ts` for both databases, as ADR 0005 planned.

**Why a count is not a weaker rule 4.** A log with one row per attempt must either grow without limit or stop recording at some point. The first lets a stranger fill the database, and the second hides what comes after. A count does neither. What it gives up is the exact time of each attempt between the first and the last.

### The MCP library

13. **Stay on version 1 of the MCP SDK** (1.32.3, the newest version 1 on npm on 2026-12-25). It includes a web transport whose documentation names Cloudflare Workers, and our tests run it in Cloudflare's runtime. Both the local server and the Worker use the same tools from `src/mcp.ts`.
14. **No sessions and no open streams.** Each call is one request and one JSON answer, because all state is in the database.
15. **The Worker is bundled with `esbuild`** into `dist/bundled/worker.js`, because the SDK is many files. `esbuild` is also what Cloudflare's `wrangler` uses ([wrangler configuration](https://developers.cloudflare.com/workers/wrangler/configuration/), read on GitHub 2026-12-25). The tests run the bundled file.

## Consequences

- **Task 2.5** must deploy `dist/bundled/worker.js` as it is (`no_bundle` in `wrangler`), so what was tested is what runs. A deploy replaces plain variables that were set in the dashboard, unless `keep_vars` is on (same page, checked 2026-12-25). So it must set `keep_vars`, or `PUBLIC_BASE_URL` would vanish and the gate would refuse everything.
- **A flood can still use up the free daily allowance.** Each refused call costs one request and at least one row written. That stops the gate, which is safe, and storage stays small either way. Task 2.4 reduces it (ADR 0007).
- In the local simulator a call to `/mcp` took about 5 ms in total, including the test's own overhead, against a limit of 10 ms of processing. The live service has not been measured.
- An error while sending a notification is logged by its type only. Its message could contain the ntfy token. If ntfy itself refuses, its HTTP status and numeric error code are also recorded and given to the agent, but never its text.

## Alternatives considered

- **`createMcpHandler` with version 2 of the MCP SDK**, which ADR 0005 expected ([handler docs](https://developers.cloudflare.com/agents/model-context-protocol/apis/handler-api/), read on GitHub 2026-12-25). Not chosen: it adds the `agents` package and moves the working local server to a new SDK, with no benefit for two simple tools.
- **Writing the MCP protocol by hand.** Rejected: less to install, but more to get wrong.
- **Letting `events` hold rows without a request.** Rejected: SQLite would need the audit log to be copied into a new table, and strangers could then fill it.
- **Recording only the first few attempts each day.** Rejected: it hides everything after the limit.
- **Only writing to Cloudflare's console.** Rejected: those logs are not kept with the gate's data.
- **One credential for everything.** Rejected: the agent could then spend an approval without the executor.
- **OAuth.** Rejected for now: there is one owner, one agent, and one executor, and a fixed header is enough.
