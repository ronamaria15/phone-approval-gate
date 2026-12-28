# phone-approval-gate

An approval gate: an agent asks, the owner answers on their phone, and the action runs only with a valid approval. This is a teaching project, so explain why as well as what, in plain language.

## Commands

- Install: `npm ci`
- Build and run all tests: `npm test`

Needs Node 22.13 or later, for the built-in `node:sqlite`.

## Rules that must not be weakened

1. An approval covers one exact action. What was approved is what runs.
2. The code that performs an action enforces the gate. Never rely on the agent to behave.
3. Default deny: no answer, an unknown action, an error, or a timeout all mean no.
4. Every request, decision, and refusal goes in the audit log, which is append-only.
5. An old decision never covers a new request (ADR 0001).

If a task seems to need one of these relaxed, stop and ask the owner.

## How to work

- Take tasks from `docs/TASKS.md`, in order. One task per PR.
- Write the test first and see it fail for the expected reason.
- For a security rule, test the attack (a swapped command, a forged link), not only the normal path.
- Record a design decision as the next numbered file in `docs/decisions/`, including the alternatives rejected.
- A database change is a new numbered migration in `src/db.ts`. Never edit a migration that has shipped. Test the upgrade from the previous version.
- In the server, write logs to stderr only. Stdout is the MCP channel.
- Never commit secrets, a real ntfy topic, or `.db` files.
- Every commit must use the owner's email. Before the first commit in a session, run `git config user.name "Rona Maria Rodrigues"` and `git config user.email ronamaria15@gmail.com`. The `commit-email` check enforces this.

## Phone approval

Before you merge, deploy, delete data, or send anything outside this project:

1. Call `request_approval` with the exact action.
2. Wait, and check with `check_approval`.
3. Go ahead only if the result is `approved`, and do exactly what was approved.

Denied, expired, an error, or no answer all mean no. If anything changes, ask again.

Pushing a task branch and opening its PR do not need this. An approval does not lift the limits under "Unattended runs". GitHub enforces it for merges into `main` (task 3.3). Nothing enforces the rest yet, so follow it yourself.

## Unattended runs

- If one of your PRs is still open, work on that PR (failing tests, review comments) or stop. Do not start another task.
- Skip tasks marked **Owner**, and anything that depends on one that isn't done.
- Never merge a PR, push to `main`, approve a gate request, or change repository settings.
- If you are blocked or a task is unclear, say what you need in the PR and stop. Do not guess.
- In the PR, say what you tested and what you did not. Tick the task in `docs/TASKS.md` in the same PR.
