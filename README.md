# phone-agent-gate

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

## Use cases

Ordered from what we'll build first to what we're aiming for.

### Phase 1: Local approval loop (in progress)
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
- **Phase 1, step 2 (done in code, not yet tested on a real phone):** ntfy notifications with Approve and Deny buttons, a signed webhook that records the decision, and idempotency keys for retries (ADR 0002).
- **Phase 1, step 3 (done in code):** SQLite persistence, an append-only audit log, and a `users` table so every decision names its approver (ADR 0003).
- **Phase 1, step 4 (done in code):** single-use approvals and an executor that runs an action only with a valid, unused approval (ADR 0004).
- **Phase 2, hosting (in progress):** the same rules now also run on a Cloudflare Worker that stores requests and decisions in a Durable Object (ADR 0005). It is tested in Cloudflare's local simulator and not deployed yet.
- **Next:** remote access for agents and executors, so the phone buttons work from anywhere, then the first real gated action from a GitHub Action.

## Running a gated action

```bash
node dist/execute.js --request <request_id> --hash <hash>
```

The command is part of the approval, as `params: {"command": "npm", "args": ["publish"]}`. The executor runs exactly that, without a shell, and does not accept a command from its caller. Your phone shows the same command above the agent's own summary.

It runs only if the approval is approved, unexpired, unused, and matches the hash. Otherwise it's refused with exit code 2, and nothing runs.

## Configuration

The server reads configuration from environment variables. Nothing secret is stored in code.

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

`src/worker.ts` is the hosted version of the gate, still being built. For now it does one thing: it receives the phone's signed decisions at `POST /decide`, stores valid ones, and refuses and logs forged ones. It answers nothing else, because asking, checking, and spending need credentials first (task 2.3).

The rules are not written twice. `ApprovalStore` talks to a small interface in `src/database.ts`, and each kind of storage has an adapter: `src/db.ts` for a SQLite file and `src/durable-db.ts` for the Durable Object. The same test cases, attacks included, run on both.

The Worker uses `WEBHOOK_SECRET`, `OWNER_ID`, and `OWNER_NAME` from the table above. Without a valid `WEBHOOK_SECRET` it refuses everything with status 503.

## Running the tests

```bash
npm install
npm test
```

The tests need Node 22.19 or later, because the Cloudflare simulator (`miniflare`) does. It runs on your computer and needs no Cloudflare account.

## Architecture (planned)

```
Agent (Claude Code / GitHub Action)
   |  MCP tools: request_approval, check_approval
   v
Approval server  ----push---->  ntfy  ----->  Phone (Approve / Deny buttons)
   ^                                              |
   |_____________ signed webhook <________________|
   |
   v
Executor (checks approval hash before acting)
```
