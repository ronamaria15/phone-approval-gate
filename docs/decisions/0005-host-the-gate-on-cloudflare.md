# 0005: Host the gate on Cloudflare Workers with a SQLite Durable Object

- **Status:** Accepted. ADR 0018 removes the SQLite file adapter, and says what another host would need.
- **Date:** 2026-12-25

## Context

The gate runs on one machine. The approval server and the executor open the same SQLite file. The agent never opens it: it talks to the server over a local MCP connection (stdio). The phone cannot reach it without a tunnel, and a Claude cloud session is a different machine that disappears when it ends.

What the owner asked for:

- About 5 requests a day, free if possible.
- A working MCP server, with Cloudflare storing the requests and decisions ("consent").
- A database interface, so the gate could move to Render later.
- The likely use: Claude cloud sessions build this project, and the owner is asked on their phone before every merge.
- Setup that can be managed from a phone.

The rules in `CLAUDE.md` apply wherever the gate runs. This ADR chooses a host. It changes no code.

### How the facts were checked

All prices and limits were checked on **2026-12-25**. The vendor sites could not be opened from the build session, so each source is marked:

- **[G]**: the vendor's own documentation source, read on GitHub (`cloudflare/cloudflare-docs`, `github/docs`, `binwiederhier/ntfy`). The link is to the published page.
- **[S]**: text from the vendor's own page, seen through a web search. Weaker than reading the page. Confirm it before paying for anything.
- **[T]**: tested in Cloudflare's local Workers runtime (`miniflare` 4.20260730.0). This is strong evidence, but it is not the live service.

## Decision

Host the gate on **Cloudflare Workers Free, with all its data in one SQLite-backed Durable Object**.

A Worker is code that Cloudflare runs when a request arrives. A Durable Object is a single named instance of a class, with its own private SQLite database. One object named `gate` would hold every request and the audit log.

Why this one:

1. **It is free at this size**, with no expiring database.
2. **The database stays SQLite and stays synchronous.** The rules the database enforces today (triggers, foreign keys) worked in the test below.
3. **There is one copy of the data and one thread using it.** That suits "an approval is spent once".
4. **It needs no server upkeep**, and setup is done in a web dashboard.

It is not the smallest code change. Fly.io or paid Render is, because they keep the SQLite file. If the owner cared most about changing little code, Fly.io would win.

**Hosting alone does not stop an unapproved merge.** See "What must be true for this to be safe".

## Options compared

### Price

| Option | Monthly cost at 5 requests a day | What to know |
|---|---|---|
| **Cloudflare Workers + Durable Object** | **$0** | Free plan: 100,000 requests and 13,000 GB-s a day, 5 million rows read and 100,000 rows written a day, 5 GB stored. Over a limit, operations fail until 00:00 UTC [G: [Durable Objects pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/), checked 2026-12-25]. The paid plan starts at $5 a month [G: [Workers pricing](https://developers.cloudflare.com/workers/platform/pricing/), checked 2026-12-25]. |
| **Cloudflare Workers + D1** | **$0** | The same daily row limits, 5 GB in total [G: [D1 pricing](https://developers.cloudflare.com/d1/platform/pricing/), checked 2026-12-25], and 500 MB per database [G: [D1 limits](https://developers.cloudflare.com/d1/platform/limits/), checked 2026-12-25]. |
| **Render, paid, with a disk** | **$7.25** | $7 for the smallest always-on service plus $0.25 per GB of disk [S: [Render pricing](https://render.com/pricing), checked 2026-12-25]. |
| **Render, free** | $0, but **not usable** | No disk, so the SQLite file is lost on every restart, deploy, or sleep. It sleeps after 15 idle minutes. Free Postgres expires after 30 days [S: [Render free](https://render.com/docs/free), checked 2026-12-25]. Losing the audit log breaks rule 4. |
| **Fly.io, small machine with a disk** | **$2.34 of usage, covered by a $5 allowance** | $2.19 for the smallest machine plus $0.15 per GB of disk [S: [Fly.io pricing](https://fly.io/pricing/), checked 2026-12-25]. The $5 allowance needs a card. Past $5, the whole month is billed from the first cent, with no spending cap [S: [Fly.io Free plan](https://docs.fly.io/about/free-plan), checked 2026-12-25]. |

**Would we stay inside the free limits?** Suppose each of 5 requests is checked every 15 seconds for 30 minutes. That is 600 checks a day. Each check writes one audit event, which counted as 2 rows in the test, so about 1,200 rows of the 100,000 allowed.

### Code changes

Every option needs task 2.3 (HTTPS access with separate credentials), because the agent and executor are on other machines. This table shows what comes on top of that.

| Part | Cloudflare + Durable Object | Cloudflare + D1 | Render paid or Fly.io |
|---|---|---|---|
| Database rules in SQL | Kept | Kept | Kept |
| `src/db.ts` | New way to open the database and run migrations | Same, and asynchronous | None |
| `ApprovalStore` | Uses the small interface below; stays synchronous | Every method becomes `async`, and so does every caller | None |
| `src/server.ts`, `src/webhook.ts` | New Worker entry point. `handleDecision` can stay as it is | New entry point, and `handleDecision` becomes `async` | Listen on the host's address, not only 127.0.0.1 |
| Signing and hashing | Kept: [`node:crypto` is supported](https://developers.cloudflare.com/workers/runtime-apis/nodejs/) [G, checked 2026-12-25] | Kept | None |
| Executor | Spends over HTTPS | Spends over HTTPS | Spends over HTTPS |
| Upkeep | None for a server | None for a server | Restarts, disk size, and Node updates |

### Where secrets are stored

| Host | How | Can it be read back? |
|---|---|---|
| **Cloudflare** | Encrypted "secret" on the Worker, added in the dashboard under **Settings > Variables and Secrets**. Plain variables are not encrypted, so the type must be **Secret** [G: [Workers secrets](https://developers.cloudflare.com/workers/configuration/secrets/), checked 2026-12-25] | Hidden in the dashboard and command line after saving |
| **Render** | Environment variables or secret files, encrypted with AES-256 [S: [Render on secrets](https://render.com/blog/how-render-keeps-secrets-safe), checked 2026-12-25] | We found nothing saying the dashboard hides them. Protected environments can limit who sees them [S: [Render projects](https://render.com/docs/projects), checked 2026-12-25] |
| **Fly.io** | Encrypted vault, given to the machine when it starts [S: [Fly.io secrets](https://fly.io/docs/apps/secrets/), checked 2026-12-25] | Not through the command line or API |

On every host, the running code can read its secrets. Whoever can deploy code can therefore take them.

## How each approach changes the database

The gate relies on the database for four things: atomic changes, triggers that refuse bad changes, foreign keys, and a schema version. This is what happens to each.

| | SQLite file (now, Render paid, Fly.io) | Durable Object | D1 |
|---|---|---|---|
| Where it is | A file on one disk | Inside one object; only its own code opens it | A separate service, called over the network |
| Calls | Synchronous | Synchronous | Asynchronous |
| `BEGIN` / `COMMIT` | Works | **Refused.** Use `ctx.storage.transactionSync()` [G: [storage API](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/), checked 2026-12-25] [T] | **Refused.** Use `batch()` [G: [D1 SQL](https://developers.cloudflare.com/d1/sql-api/sql-statements/), checked 2026-12-25] [T] |
| `PRAGMA user_version` | Works | **Refused.** Keep the version in a table [G: same page] [T] | Refused [T]. We did not find it in the docs |
| Triggers with `RAISE(ABORT)` | Work | Work [T] | Work [T] |
| Foreign keys | On, because we turn them on | On by default [T] | On by default [S: [D1 foreign keys](https://developers.cloudflare.com/d1/build-with-d1/foreign-keys/), checked 2026-12-25] [T] |
| `RETURNING` | Works | Works [T] | Works [T] |
| Undo to an earlier time | Disk snapshots | Any point in the last 30 days [G: storage API]. Never put an old copy back into use: see "Recovering from bad data" | 7 days on the free plan [G: [Time Travel](https://developers.cloudflare.com/d1/reference/time-travel/), checked 2026-12-25] |

**Why Durable Object over D1.** `ApprovalStore` reads a row, decides, writes, and then writes the audit event. In a Durable Object that can be one synchronous transaction, so nothing else runs in between. With D1, each step is a network call, and another request can arrive between steps. D1 can still be safe with a single guarded `UPDATE`, which [its docs recommend](https://developers.cloudflare.com/d1/best-practices/query-d1/) [G, checked 2026-12-25], but every method would need to be rewritten and reviewed for that gap.

### What was tested

The SQL from `src/db.ts` was run in the local Workers runtime, in both a Durable Object and D1:

- The migrations as shipped **failed**, because of `BEGIN`. The same SQL without `BEGIN`, `COMMIT`, and `PRAGMA user_version` worked.
- Changing or deleting an audit event was refused. So was changing a decision, and spending an approval again without the `WHERE` guard.
- A second guarded spend changed nothing. In D1, two sent together gave one success.
- In the Durable Object, an error inside `transactionSync` undid the change.

The vendor docs we read do not promise triggers. **The check that settles it:** task 2.3 or 2.5 runs these same attacks against the deployed Worker, using a separate test object, before the gate is trusted.

### Migrations

Shipped migrations must not be edited, and they cannot run on Cloudflare. The proposal respects both facts:

- `src/db.ts` keeps versions 1 and 2 exactly as they are, for SQLite files.
- The Durable Object always starts empty, so it gets its own first migration that creates the version 2 schema. Its version number lives in a `schema_version` table.
- A test creates both databases and compares their tables and triggers, so the two cannot drift apart.
- From version 3, a migration is written once, without `BEGIN` or `user_version`. Each adapter adds its own transaction and version handling.

## The database interface

`ApprovalStore` would depend on this instead of on `node:sqlite`:

```ts
interface GateDatabase {
  // Runs one statement and returns its rows.
  all<Row>(sql: string, ...params: (string | number | null)[]): Row[];
  // All changes inside happen, or none do. The callback must not be async.
  transaction<T>(work: () => T): T;
}
```

| Adapter | `all` | `transaction` |
|---|---|---|
| SQLite file (tests, Render, Fly.io) | `db.prepare(sql).all(...params)` | `BEGIN IMMEDIATE`, then `COMMIT` or `ROLLBACK` |
| Durable Object | `ctx.storage.sql.exec(sql, ...params).toArray()` | `ctx.storage.transactionSync(work)` |

Two details matter for safety:

- **Count returned rows, not "rows written".** Today the code checks `result.changes === 1`. The nearest Durable Object value, `rowsWritten`, also counts index rows: inserting one request reported 3 [T]. So decisions and spends should end in `RETURNING id`, and succeed only if exactly one row comes back.
- **Put each change and its audit event in one transaction.** Today they are two separate steps, so a crash between them could leave a decision with no log entry. Record a refusal and return normally; throwing an error would undo the log entry too.

The interface is synchronous on purpose. It fits a move to Render **with a paid disk**. It does not fit Render Postgres or D1, which are asynchronous. Supporting those would mean making the whole store `async`, which is not worth doing for a move that may never happen.

**As built in task 2.2a.** The design above was followed, with these details added:

- Transactions must not be nested. SQLite refuses a `BEGIN` inside another, so each store method opens exactly one.
- The Durable Object checks `WEBHOOK_SECRET` itself, as well as the Worker. An empty key would let anyone sign an approval, so the object does not rely on its caller.
- The tests use `miniflare` 5.20261217.1, because `npm audit` reported known vulnerabilities in the packages that version 4 installs [checked 2026-12-25]. It is used only for tests, and is never deployed.
- Task 2.5 must deploy `dist/bundled/worker.js` (changed in task 2.3, see below) with the settings the tests use (`src/test/simulator.ts`): the `nodejs_compat` flag, the same compatibility date, and a `GATE` binding to the SQLite-backed class `Gate`. The files in `dist/test` and `dist/bundled/test` must never be deployed: they can create requests without a credential.

**As built in task 2.3.** [ADR 0006](0006-remote-access.md) records the details. Two things differ from this ADR: the project stays on version 1 of the MCP SDK instead of using `createMcpHandler`, and the build now makes one bundled file to deploy. The credentials are named `REQUEST_CREDENTIAL` and `SPEND_CREDENTIAL`.

**As built in task 2.5.** [ADR 0008](0008-deploy-and-check-the-live-gate.md) records the deploy settings, the health check, and the attacks on the deployed Worker. The owner's steps are in [SETUP.md](../SETUP.md).

### Switching hosts safely

If two hosts are live with copies of the same approval, each could allow it to be spent once. That is two uses of one approval. So never run both, and never copy live approvals:

1. **Stop the old gate completely**, as described below. It must refuse requests, checks, and decisions too, not only spends.
2. Export its database, confirm the export is complete, and keep it as the archive of the audit log.
3. Start the new gate empty, with a new `WEBHOOK_SECRET` and new credentials. Old phone links and approvals cannot work there.
4. Point the agent and executor at the new address. Never turn the old gate back on.

Why stop everything first: requests, checks, decisions, and refusals all write audit events. Any that arrive after the export would be missing from the archive, which breaks rule 4. Any request still waiting has to be asked again. That is the default-deny rule working.

**Stopping the gate on Cloudflare:**

1. Pause automatic deploys. A later deploy can turn the `workers.dev` address back on [G: [workers.dev](https://developers.cloudflare.com/workers/configuration/routing/workers-dev/), checked 2026-12-25].
2. Remove `WEBHOOK_SECRET` and both credentials. The Worker must refuse everything when one is missing, as the local server already refuses to start without `WEBHOOK_SECRET`. Task 2.3 should test this.
3. Turn off the `workers.dev` address, and any custom domain. Check that the address no longer answers, and give calls already in progress a minute to finish.

On Render or Fly.io, stop the service but keep its disk.

**Checking the export.** Cloudflare's `cf durable-objects export` command reads a stored copy that can be slightly behind, so the newest events may be missing even when it reports `incomplete: false` [G: [database export](https://developers.cloudflare.com/durable-objects/observability/export-database/), checked 2026-12-25]. After stopping the gate, look up the number of audit events and the last one in Data Studio, which asks the object itself. Export again until the file matches and `incomplete` is false. We have not tried this.

### Recovering from bad data

Going back in time has the same danger: a spent approval can look unspent, and later audit events disappear. Cloudflare's restore replaces the live data in place. So the order matters:

1. **Stop the gate**, as above. Nothing can be spent from here on.
2. **Export the current data**, even if it is damaged, and check the export. It holds the newest audit events.
3. **Only if records are missing**, export an earlier copy to a separate file, for reading. `cf durable-objects export --timestamp` does this for the last 30 days without changing the live object [G: database export]. With a SQLite file, open a snapshot as a separate copy.
4. **Start an empty gate** with a new `WEBHOOK_SECRET` and new credentials. On Cloudflare this means a new object name, such as `gate-2`, so the old object stays as it was.

**Never turn spending back on for restored data**, and do not use the in-place restore on the gate.

## Building it on Cloudflare

### The pieces

```
Claude cloud session --MCP over HTTPS, request credential--> Worker --> Durable Object "gate"
Phone (ntfy buttons) --signed link------------------------->   |          (requests, audit log)
GitHub Action        --HTTPS, spend credential------------->   |
```

- **MCP server.** The Worker offers `request_approval` and `check_approval` at an HTTPS address. Cloudflare documents [`createMcpHandler`](https://developers.cloudflare.com/agents/model-context-protocol/apis/handler-api/) for this [G, checked 2026-12-25]. It uses version 2 of the MCP SDK; this project uses version 1, so task 2.3 must plan that change.
- **Claude's connection.** Add the address as a custom connector, with the request credential as a fixed header. Claude hides it after saving [S: [connector guide](https://claude.com/docs/connectors/custom/remote-mcp), checked 2026-12-25]. Connector traffic goes through Anthropic's servers, so the session does not need the address on its allowed list [S: [cloud environments](https://code.claude.com/docs/en/cloud-environments), checked 2026-12-25].
- **Who asks before a merge.** The Claude session asks and waits, using its connector. It then gives the request id and hash to a GitHub Action, which holds only the spend credential. The Action must check for itself that the approved action names this repository, PR, and commit, and refuse if anything differs. The session is not trusted for that (rule 2).
- **Why the Action does not wait.** A waiting Action uses paid time in a private repository: $0.006 a minute on a standard Linux runner [G: [Actions billing](https://docs.github.com/en/billing/concepts/product-billing/github-actions), checked 2026-12-25]. GitHub Free includes $12 a month [G: [included usage](https://docs.github.com/en/billing/reference/product-usage-included), checked 2026-12-25], about 2,000 minutes, shared with the test runs. Five requests a day that each wait 30 minutes would use 4,500 minutes, or $27.
- **Executor.** A Worker cannot run commands, so the executor stays where the action happens. Its spend call must return the approved action **in the same response**, and it runs only that. If the gate is unreachable, slow, or gives an unclear answer, it refuses. If the reply to a successful spend is lost, the approval is used up and the owner is asked again.
- **Address.** The free `workers.dev` address is enough to start. Cloudflare describes it as meant for personal projects that are not business-critical [G: [workers.dev](https://developers.cloudflare.com/workers/configuration/routing/workers-dev/), checked 2026-12-25].

### What the owner sets up (tasks 2.2 and 2.5a)

**Recommended: a Cloudflare account, and no key to copy anywhere.** Use Cloudflare's own GitHub connection, [Workers Builds](https://developers.cloudflare.com/workers/ci-cd/builds/). It starts a build when `main` changes, and its key stays inside Cloudflare. It does not wait for the GitHub `test` check, so the build must run the tests itself (step 5). The free plan includes 3,000 build minutes a month [G: [build limits](https://developers.cloudflare.com/workers/ci-cd/builds/limits-and-pricing/), checked 2026-12-25].

1. Create a Cloudflare account used only for this gate, on the Free plan, with two-factor sign-in. (The owner has created the account.)
2. Stop there until the Worker code exists. Then connect this one repository in the dashboard, with `main` as the production branch.
3. **Turn preview builds off.** Otherwise a build runs code from any branch the agent pushes, in the place that holds the deploy key.
4. Reduce the automatic key. By default it can also edit KV, R2, and routes on every zone [G: [build configuration](https://developers.cloudflare.com/workers/ci-cd/builds/configuration/), checked 2026-12-25]. Under **My Profile > API Tokens**, try keeping only Account Settings (read), Workers Scripts (edit), User Details (read), and Memberships (read). We have not tested that this smaller set is enough. The separate account limits the damage either way.
5. **Make the deploy depend on the tests**, which task 2.5 requires. The default deploy command, `npx wrangler deploy`, runs no tests [G: build configuration]. Set it to `npm run deploy`, with a `deploy` script in `package.json` of `npm test && wrangler deploy`. The `&&` means a failed test stops the deploy. The Cloudflare docs we read do not say that a failed *build* command stops the deploy, so do not rely on that. Task 2.5 adds the script and proves it with a deliberately failing test.

**If a key is needed instead** (for example, to deploy from GitHub Actions), create an **account-owned API token** with the **Editor** role on **this one Worker**. It needs no separate Durable Object, D1, or route permission. Creating the Worker the first time needs Workers **Admin**, so do that in the dashboard instead of making a stronger key [G: [Workers roles](https://developers.cloudflare.com/workers/authorization/workers/), [Durable Object roles](https://developers.cloudflare.com/workers/authorization/durable-objects/), checked 2026-12-25].

**Never give that key to a Claude session.** Even the narrow Editor role can replace the gate's code, change its secrets, and [edit its database](https://developers.cloudflare.com/durable-objects/observability/data-studio/) [G, checked 2026-12-25]. An agent holding it could approve itself. Claude's docs also say anyone using an environment can read its variables [S: [cloud environments](https://code.claude.com/docs/en/cloud-environments), checked 2026-12-25].

### Where each runtime secret lives

| Secret | Stored in | What it allows |
|---|---|---|
| `WEBHOOK_SECRET` | Cloudflare Worker secret only | Signing Approve and Deny links. Whoever has it can approve |
| `NTFY_TOPIC`, `NTFY_TOKEN` | Cloudflare Worker secrets only | Sending to the phone, and reading the topic. Messages contain working Approve links, so whoever can read the topic can approve |
| Request credential | Worker secret, and the Claude connector's header | Asking and checking. Not spending or approving |
| Spend credential | Worker secret, and GitHub Actions | Spending an approved request. Not asking or approving |

The names of the last two are for task 2.3 to choose.

### Doing this from a phone

Account creation, connecting GitHub, and adding secrets are all documented as dashboard steps, with no command line. **Nobody has tried them on a phone screen yet.** Fly.io's documented setup starts with its command-line tool, which makes it harder from a phone. Render also has a web dashboard.

One rare job does need a computer: exporting the database when switching hosts or recovering, because it uses a command or an API call. Stopping the gate is done in the dashboard, so an emergency stop does not have to wait for that computer. The export needs Editor access, so do not hand it to a Claude session.

## What must be true for this to be safe

Cloudflare does not force any rule in `CLAUDE.md` to be relaxed. These conditions still have to hold:

1. **The agent must not be able to merge without the gate.** This is the largest gap, and no host fixes it. On the check date this repository was private, and the build session's GitHub access reported admin rights. Branch protection on private repositories needs GitHub Pro or higher [S: [protected branches](https://docs.github.com/repositories/configuring-branches-and-merges-in-your-repository/defining-the-mergeability-of-pull-requests/about-protected-branches), checked 2026-12-25]. Until the agent's own access cannot merge, the gate is only advice (rule 2). Requiring a pull request and passing tests, as in task 1.2, is not enough by itself: the agent could still press merge.
2. **A merge changes the gate itself.** `main` deploys automatically once the tests pass, so an unreviewed merge could replace the gate's code. Passing tests do not prove the change is safe, because the same merge can change the tests. This makes condition 1 more important.
3. **GitHub secrets need care.** This covers the spend credential and the merge credential. Limiting a secret to `main` uses environment secrets, which also need GitHub Pro or higher for a private repository [S: [environments](https://docs.github.com/en/actions/reference/workflows-and-actions/deployments-and-environments), checked 2026-12-25]. An ordinary repository secret could be read by a workflow the agent adds on its own branch.
4. **Append-only stops the application, not the account owner.** Anyone with Editor access to the Worker can edit the data, as anyone with the disk can today. Protect the account.
5. **Hitting a free limit must mean no.** A flood of requests could use up the daily allowance and stop the gate until 00:00 UTC. That blocks approvals but must never allow an action. Task 2.4 reduces the risk.

## Consequences

- The phone buttons work from anywhere, and cloud sessions can ask for approval.
- There are two database adapters to test. The same store tests should run against both.
- Local development on a SQLite file keeps working.
- **A phone alert may fail to send.** ntfy.sh allows 250 messages a day per visitor [G: [ntfy limits](https://docs.ntfy.sh/publish/#limitations), checked 2026-12-25] and usually identifies a visitor by IP address. Workers may share addresses with other customers, so their messages could use up our allowance. This is a guess, not something we measured. A failed alert leaves the request to expire, which is safe but annoying. Test it in task 2.6; an ntfy account token may help.
- **Rolling back has a limit.** Cloudflare refuses to roll back past a change to the Durable Object class itself, and a rollback does not undo data changes [G: [rollbacks](https://developers.cloudflare.com/workers/versions-and-deployments/rollbacks/), checked 2026-12-25]. Task 2.5 should document this.
- **The free plan allows 10 ms of processing per request** [G: [Workers limits](https://developers.cloudflare.com/workers/platform/limits/), checked 2026-12-25]. Waiting does not count. The gate does little work, but the MCP library has not been measured against this.

## What the owner decided (2026-12-25)

1. **Accepted this ADR** by merging it.
2. **The Claude session asks before a merge**, and the GitHub Action only checks, spends, and merges. The alternative was for the Action to ask and wait, which uses paid minutes and puts the request credential in GitHub. Task 3.1 is reworded.
3. **No deploy key goes into a Claude environment.** Task 2.2 is reworded.
4. **The storage move is its own task**, 2.2a, before 2.3. Cloudflare gets a separate first migration, and the shipped ones stay untouched.

**Still open: how to stop the agent merging directly.** The options are GitHub Pro, making the repository public, or giving the agent less GitHub access. This must be settled before task 3.1.

## Alternatives considered

- **Cloudflare D1.** Not chosen: also free, but it makes the whole store asynchronous and opens gaps between reading and writing, with no benefit at this size.
- **Fly.io with a disk.** The strongest alternative, and the least code. Not chosen because it needs a card with no spending cap, leaves a server to look after, and starts from a command line.
- **Render with a paid disk.** Little code to change and simple to run, but $7.25 a month. This is the fallback if Cloudflare does not work out.
- **Render free.** Rejected: it loses the audit log.
- **Keep the gate on one computer with a tunnel.** Rejected: that computer must stay on, and cloud sessions depend on it.
