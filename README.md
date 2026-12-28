# phone-approval-gate

A phone-based approval gate for AI agents. An agent describes an action it wants to take, your phone gets a notification with the exact details, and the action runs only if you approve that exact version of it.

This is a teaching project. Each phase is built to teach one core idea, and each phase's notes explain why it's built the way it is.

## The idea in one paragraph

Agents will increasingly act on our behalf: merging code, spending money, sending messages, changing infrastructure. Asking "are you sure?" inside the agent's own terminal is not enough, because the agent can skip the question, and the person may not be at the keyboard. This project moves the decision outside the agent, to a channel the agent can't control, and makes the approval specific to one exact action.

## Principles

1. **Approvals bind to exact actions.** An approval covers a hash of the action's parameters. Change one parameter and the approval is void.
2. **The executor enforces the gate, not the model.** A tool the agent can ignore is advice. The thing that actually performs the action must check approval first.
3. **Default deny.** No answer, an unknown action, or a timeout all mean "no."
4. **Every decision is recorded.** What was requested, what was decided, by whom, and when.
5. **Structured actions, not free text.** Approval is about data the executor will use, with a human-readable summary for the phone.

## How to use it

**One gate belongs to one person and one phone.** It can serve all of that person's repositories. There are no accounts to sign up for, and it cannot ask a second person.

| You want to | Do this |
|---|---|
| Set up your own gate | [Set up your own gate](#set-up-your-own-gate) |
| Use a gate you already have in another of your repositories | [Use it in another repository](#use-it-in-another-repository) |
| Use the gate of someone else | Not supported. Every request would go to their phone, and they would decide. Set up your own |

### Set up your own gate

You need a GitHub account, a free Cloudflare account, an Android phone with Chrome, and Claude with custom connectors. Another phone or agent may work, but nobody has tried. [docs/SETUP.md](docs/SETUP.md) has every step, written for a phone:

1. **Get your own copy of this repository,** and put your details in place of the owner's: the name and email in `CLAUDE.md`, and the email in `.github/scripts/check-commit-email.sh`. Otherwise the `commit-email` check fails for you. In the guide, use the name of your copy wherever it says `phone-approval-gate`.
2. **Deploy it to your Cloudflare account,** with secrets that you make yourself (Parts 1 to 5). Nothing is shared with the owner's gate.
3. **Connect Claude to it** (Part 6). The connector holds the secret that lets Claude ask, but never approve.
4. **Register your phone** (Part 7). Install the gate's `/setup` page on your Home screen, enter `OWNER_CREDENTIAL`, and allow notifications. That phone gets the alerts from then on.
5. **Try it:** approve one request, deny one, and let one run out (Part 8).
6. **Optional:** let the gate merge pull requests (Part 9), and let nothing else change `main` (Part 10).

**A new phone?** Register it the same way. Only the newest registration works, so the old phone stops at once.

### Use it in another repository

There is nothing to install or copy there. For approvals:

1. In a Claude chat on that repository, check that your gate's connector is on.
2. Add this to its `CLAUDE.md`:

   ```
   ## Phone approval
   Before you merge, deploy, delete data, or send anything outside this project,
   call request_approval with the exact action. Go ahead only if check_approval
   says "approved". Denied, expired, an error, or no answer all mean no.

   To merge a pull request, use the type merge_pr, the target owner/repo#number, and
   the params {"commit": "<full id of the newest commit>"}. The gate does the merge.
   Never merge yourself.
   ```

   Leave out the second paragraph if you do not set up merging there.

For merging with one tap, also:

3. Give the gate's GitHub App access to the repository: on GitHub, **Settings > Applications > Installed GitHub Apps > Configure**.
4. Add the repository and its checks to `MERGE_REPOS` in Cloudflare, after a `;`, and select **Deploy**: `you/first: test; you/second: build`. It needs at least one check from GitHub Actions, and its main branch must be called `main`.
5. To stop merges that go around the gate, add the rule from Part 10 there too. That needs a public repository or GitHub Pro.

**Without a rule like that, `CLAUDE.md` is only a request to the agent.** The gate can enforce only what it does itself, and today that is merging.

All your repositories share the limits of 5 new requests an hour and 20 a day.

## Use cases

Ordered from what we'll build first to what we're aiming for.

### Phase 1: Local approval loop (done)
- **Gate a single action from a local agent.** Claude Code asks to run a deploy script. You approve on your phone, and the script runs only with that approval.
- **Learn the trust model.** Show what happens when the agent changes parameters after approval (it's rejected), and when you ignore the request (it expires).

### Phase 2: Phone notifications
- **Approve from anywhere.** An agent working at your desk asks for approval while you're in another room or on a train. You tap Approve on the lock screen.
- **Approve with context.** The notification shows a one-line summary and the key parameters, so you can decide in five seconds.

### Phase 3: Unattended agents
- **Nightly dependency upgrades.** A scheduled GitHub Action upgrades dependencies, runs the tests, and opens a PR. Routine steps run unattended, and merging waits for your approval the next morning.
- **Overnight research or refactoring.** A cloud agent works through a backlog overnight, pausing only when it wants to take an irreversible step.
- **Deadline-safe defaults.** If you don't respond before a set time, the agent stops and leaves a summary instead of guessing.

### Phase 4: Multiple agents, multiple actions
- **Many action types, one gate.** Merge a PR, publish a package, delete a branch, rotate a secret, and send an email all go through the same approval system, each with its own executor and rules.
- **Policy rules.** Some actions never need approval (read-only, reversible), some always do, and some need approval only above a threshold, such as a spend limit or a number of files changed.
- **Parallel approvals.** Several agents ask at once, and the phone shows a prioritized queue.

### Phase 5: Team and production use
- **Second-person sign-off.** Production deploys need two approvals, from two different people, with the requester unable to approve their own request.
- **Audit trail.** A searchable history of every agent action, its approval, and the context it was approved in, for compliance and incident reviews.
- **Policy as code.** Approval rules live in version control, reviewed like any other change.
- **Revocation.** Revoke an agent's approval rights instantly, or disable an action type across the whole system.

### Stretch goals
- **Approve by voice or watch.** A short spoken summary and a yes or no from a smartwatch.
- **Self-serve agent onboarding.** A new agent registers, gets a scoped set of allowed actions, and its approvals are visible on a dashboard.
- **Anomaly alerts.** The gate notices unusual patterns, such as an agent asking for many approvals at 3am, and escalates.

## Current status

- **Phase 1, step 1 (done):** the core rules, the MCP tools, and tests.
- **Phase 1, step 2 (done):** ntfy notifications with Approve and Deny buttons, a signed webhook that records the decision, and idempotency keys for retries (ADR 0002).
- **Phase 1, step 3 (done):** SQLite persistence, an append-only audit log, and a `users` table so every decision names its approver (ADR 0003).
- **Phase 1, step 4 (done in code, the executor is not in daily use):** single-use approvals and an executor that runs an action only with a valid, unused approval (ADR 0004).
- **Phase 2, hosting (done):** the same rules also run on a Cloudflare Worker that stores requests and decisions in a Durable Object (ADR 0005). Remote agents can ask and check over HTTPS, and a remote executor can spend an approval (ADR 0006). Floods and oversized requests are limited (ADR 0007). Each merge deploys it once the tests pass, and a health check reports a bad deploy (ADR 0008). It is live, set up by the owner by following [docs/SETUP.md](docs/SETUP.md). The Worker, and the package in `package.json`, keep the project's first name, `phone-agent-gate`: another Worker name would start with an empty database.
- **Phase 2, alerts through Chrome (done, and tried by the owner on a real phone):** ntfy refused alerts from Cloudflare, so the gate can send them through Chrome (ADR 0009). The owner sets up one phone at `/setup` (ADR 0011) and chooses Chrome with the setting `ALERTS`. Tapping the alert opens a page of the gate that shows the whole request, with Approve and Deny (ADR 0012). After a clear result it closes itself in 10 seconds (ADR 0016). Without the setting, ntfy works as before.
- **First real gated action (tried with the real GitHub on 2026-12-27):** the gate merges a pull request right after the owner approves it (ADR 0013, ADR 0014, and ADR 0015). It stays off until the owner adds the settings, following Part 9 of [docs/SETUP.md](docs/SETUP.md).

## Running a gated action

```bash
node dist/execute.js --request <request_id> --hash <hash>
```

The command is part of the approval, as `params: {"command": "npm", "args": ["publish"]}`. The executor runs exactly that, without a shell, and does not accept a command from its caller. Your phone shows the same command, then the exact type and target, then the agent's own summary. If an action has no command, it shows the exact type, target, and params, then the summary. Unusual characters are shown as escapes, such as `\u202e`, so nothing can hide. A request that cannot be shown in full is refused.

It runs only if the approval is approved, unexpired, unused, and matches the hash. Otherwise it's refused with exit code 2, and nothing runs.

### When the gate is on another machine

Set `GATE_URL` to the hosted gate's address and `SPEND_CREDENTIAL` to its spend credential, then run the same command. The executor spends the approval over HTTPS and runs the action that comes back in the same answer, after checking it against the hash.

If the gate cannot be reached, takes longer than 15 seconds, redirects, or answers in any unexpected way, nothing runs. It does not try again. If the answer to a successful spend was lost, that approval is used up, so ask for a new one. An action with no command is refused and not used up, because this executor only runs commands. The approved command never sees `SPEND_CREDENTIAL` in its environment.

## Merging a pull request

The hosted gate can merge by itself, with its own GitHub App. The agent asks with the type `merge_pr`, a target such as `owner/repo#14`, and the params `{"commit": "<the full id of the newest commit>"}`.

1. The gate asks GitHub whether that pull request is ready: open, not a draft, not from a fork, into `main`, no conflict, this commit as its newest, and the checks that the settings name passed. If not, the owner is not asked.
2. The page on the phone shows which pull request it is and what GitHub says about it, then the exact details. **Ask Claude about this** opens your own Claude with a question about the pull request filled in. Its answer can be wrong, and it approves nothing (ADR 0016).
3. After Approve, the gate checks again, spends the approval, and merges. The page says how it ended, and `check_approval` says it in `merge`: merged, not merged and why, or not known, if GitHub's answer was lost.

The merge commit has the owner's name and email. `/spend` refuses such an approval, with the reason `wrong_executor`. On a private repository on GitHub's free plan, nothing stops someone with write access from merging around the gate (ADR 0013). This repository is public, and a rule lets only the gate change `main` (Part 10 of [docs/SETUP.md](docs/SETUP.md)).

## Configuration

The local server reads configuration from environment variables. Nothing secret is stored in code.

| Variable | Required | Purpose |
|---|---|---|
| `WEBHOOK_SECRET` | yes, 32+ chars | Signs the Approve and Deny links |
| `NTFY_TOPIC` | for phone alerts | Unguessable topic name your phone subscribes to |
| `PUBLIC_BASE_URL` | with `NTFY_TOPIC` | Public HTTPS address the phone reaches, e.g. a tunnel URL |
| `NTFY_SERVER` | no | Defaults to `https://ntfy.sh` |
| `NTFY_TOKEN` | no | Access token for a private ntfy server |
| `WEBHOOK_PORT` | no | Defaults to `8787`, bound to 127.0.0.1 |
| `DB_PATH` | no | SQLite file for requests and the audit log. Defaults to `./approvals.db` |
| `OWNER_ID` | no | Id of the approver, recorded on every decision. Defaults to `owner` |
| `OWNER_NAME` | no | Display name for the approver. Defaults to `Owner` |

Without `NTFY_TOPIC`, approvals are still created, but no phone notification is sent.

## The Cloudflare Worker

`src/worker.ts` is the hosted version of the gate. It answers these addresses and nothing else:

| Address | Who calls it | What it needs |
|---|---|---|
| `POST /mcp` | The agent, with the tools `request_approval` and `check_approval` | `Authorization: Bearer <REQUEST_CREDENTIAL>` |
| `POST /spend` | The executor, with `{"request_id": "...", "hash": "..."}`, and `"command_only": true` if it only runs commands | `Authorization: Bearer <SPEND_CREDENTIAL>` |
| `POST /decide` | The phone's buttons | A signature for this answer. ntfy's buttons have it in the link. The approval page sends it as `Authorization: Signed ...`, which also names the phone setup, and works only while that setup is active |
| `GET /approve`, and its script and style | You, by tapping an alert from Chrome | Nothing to open them, and opening decides nothing. They exist only while `OWNER_CREDENTIAL` is set |
| `POST /approve/show` | That page, for the text of one request | Its own kind of signature, in the same header. It cannot approve or deny |
| `GET /health` | The health check, or you in a browser | Nothing. It says whether the gate works, whether it was opened at its own `PUBLIC_BASE_URL`, and which commit is running. Once a setting for merging exists, `merging` says whether merging is on |
| `GET /attack-check` | The same | Nothing. It shows the result of fixed attacks on a separate test database |
| `GET /setup`, and its script, service worker, manifest, and icons | You, in Chrome on the phone | Nothing to open them. They exist only while `OWNER_CREDENTIAL` is set |
| `POST /setup/list`, `/setup/save` | That page, to list the phone setups and to add one | `Authorization: Bearer <OWNER_CREDENTIAL>` |

A successful spend answers 200 with `{"result": "consumed", "action": {...}}`. A refusal answers `{"result": "refused", "reason": "..."}` with status 409, or 400 if the request makes no sense. A missing or wrong credential always gets the same 401.

### Limits

| Limit | What happens past it |
|---|---|
| 5 new requests in any hour, and 20 in any 24 hours | `request_approval` returns an error, and the phone stays quiet |
| 1200 audit events in an hour, mostly checks | `check_approval` answers `rate_limited`. New requests, decisions, and spends still work |
| 32 KB for each request body | 413 |
| 100 refused callers a day at each address | Callers without a valid credential or signature get 429 |

A valid credential or button link always gets through a stranger's flood, until Cloudflare's own daily limit is reached. The gate then stops, and nothing runs. The first two limits also apply to the local server. ADR 0007 explains the sizes.

The rules are not written twice. `ApprovalStore` talks to a small interface in `src/database.ts`, and each kind of storage has an adapter: `src/db.ts` for a SQLite file and `src/durable-db.ts` for the Durable Object. The same test cases, attacks included, run on both.

### Worker settings

| Setting | Required | Purpose |
|---|---|---|
| `WEBHOOK_SECRET` | yes | Signs the Approve and Deny links |
| `REQUEST_CREDENTIAL` | yes | Lets an agent ask and check |
| `SPEND_CREDENTIAL` | yes | Lets an executor spend an approval |
| `ALERTS` | no | `chrome` or `ntfy`: the one way that alerts go. Without it, ntfy. Anything else makes the gate refuse everything |
| `OWNER_CREDENTIAL` | with `ALERTS=chrome` | Lets the owner set up a phone. Without it, no phone is active and `/setup` is closed. Never give it to Claude |
| `NTFY_TOPIC` | unless `ALERTS=chrome` | The topic your phone subscribes to. ntfy allows letters, digits, `-`, and `_`, up to 64 characters |
| `PUBLIC_BASE_URL` | yes | The Worker's own `https://` address, with nothing after the host |
| `NTFY_TOKEN` | no | Access token for ntfy |
| `NTFY_SERVER` | no | Defaults to `https://ntfy.sh`. Must be `https://` |
| `OWNER_ID`, `OWNER_NAME` | no | As in the table above |

These five are for merging. Without any of them, merging is off. If one is missing or wrong, only merging stops, and `/health` says so. They also need `ALERTS=chrome`.

| Setting | Purpose |
|---|---|
| `GITHUB_APP_ID` | The App's Client ID, or its App ID |
| `GITHUB_APP_PRIVATE_KEY` | The whole text of the App's key file. It may be on one line. A secret |
| `MERGE_REPOS` | Which repositories, and the checks each needs: `owner/one: test, lint; owner/two: build`. At least one check each, reported by GitHub Actions, by the job's name alone |
| `MERGE_NAME`, `MERGE_EMAIL` | The author and committer of every merge commit |

The credentials, `WEBHOOK_SECRET`, `NTFY_TOPIC`, and `NTFY_TOKEN` if set, must each be at least 32 characters with no spaces, and all different. `openssl rand -hex 32` makes a good one; run it once for each. If anything is missing, weak, or shared, the Worker refuses everything with status 503 (`/health` says `not configured`), and its log names the setting without showing the value.

### Connecting Claude

Add a custom connector with the address `https://<your worker>/mcp` and a request header named `authorization` with the value `Bearer <REQUEST_CREDENTIAL>`. Claude's [connector guide](https://claude.com/docs/connectors/custom/remote-mcp) shows where (checked 2026-12-26). Never give Claude the spend credential. The owner uses it this way with the deployed gate.

### Deploying

[docs/SETUP.md](docs/SETUP.md) has the owner's steps, including what to do if the health check fails and how to go back to the previous version. The owner did them on an Android phone. A few details are still open, and the guide lists them. ADR 0008 explains the design.

- Cloudflare runs `npm run deploy` when `main` changes. It runs all the tests first, and uploads nothing if one fails. Do not run it yourself.
- `wrangler.jsonc` holds the deploy settings. The tests read the same file.
- After each merge, the **Health** workflow waits for the new version and checks it. If anything is wrong, or merging was set up but is off, it opens an issue assigned to the owner. It needs the repository variable `GATE_URL`.

### Known limitation

The database refuses changes to the audit log and to decisions, but only the usual kind. Someone who can run any SQL on the real database can still overwrite rows, audit events included, with `INSERT OR REPLACE`, or approve a waiting request. That takes the owner's Cloudflare account, or a change to the gate's code. No address of the gate offers it. The attack check does not test this and says so (ADR 0008).

### Which phone is active

Each setup is a row in `phone_setups`, which can only be added to. The newest is active, but only if it was made with the `OWNER_CREDENTIAL` and `WEBHOOK_SECRET` that the gate has now. If not, no phone is active. An older setup is never used again. The audit log names the setup that answered (ADR 0011).

### When an alert fails

The request is saved all the same, and nothing goes to the other channel. `notification_error` says why, in fixed words with at most a status number, and the audit log has the same words and the phone setup. If no phone is set up, it says `no phone is set up`. "Sent" means that the push service took the alert, not that the phone showed it.

### Finding refused callers

Refusals that belong to a request are in the `events` table with everything else. Those that belong to no request, such as a missing or wrong credential or a forged link for an unknown request, are counted in the `refusals` table, one row per day, place, and reason. ADR 0006 lists the reasons and the few things that are not counted. After 100 in a day, a reason continues in blocks: a count of 3 on `wrong_credential_x100` means up to 300 more. A reason that starts with `known_request_` is about a real request, and its first 100 a day are also in `events`. After those, each request still gets one event a day for each reason, marked `covers_rest_of_day`, so you can always see which requests were attacked (ADR 0007). In Cloudflare's Data Studio, open the object named `gate` and run:

```sql
SELECT * FROM refusals ORDER BY day DESC;
```

If you see `exposed_credential`, replace that credential: a working one was sent without HTTPS, where others could read it. A row with the reason `other_credential` deserves a look: someone used one of the credentials at an address that another one opens, such as the agent's to spend.

## Running the tests

```bash
npm install
npm test
```

The tests need Node 22.19 or later, because the Cloudflare simulator (`miniflare`) does. It runs on your computer and needs no Cloudflare account. They also need `git` and `bash`.

## Architecture (planned)

```
Agent (Claude Code / GitHub Action)
   |  MCP tools: request_approval, check_approval
   v
Approval server  ----push---->  Chrome or ntfy  ----->  Phone (Approve / Deny)
   ^                                                      |
   |_________________ signed answer <_____________________|
   |
   v
Executor (checks approval hash before acting)
```

## License

[MIT](LICENSE). You may use, change, and share this, if you keep the copyright notice.
