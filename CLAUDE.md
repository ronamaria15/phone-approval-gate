# phone-approval-gate

An approval gate: an agent asks, the owner answers on their phone, and the action runs only with a valid approval. This is a teaching project, so explain why as well as what, in plain language.

## Commands

- Install: `npm ci`
- Build and run all tests: `npm test`

Needs Node 22.19 or later, for the Cloudflare simulator that the tests use.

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
- A database change is a new numbered migration in `src/migrations.ts`. Never edit a migration that has shipped. Test the upgrade from the previous version.
- Never commit secrets or `.db` files.
- Every commit must use the owner's email. Before the first commit in a session, run `git config user.name "Rona Maria Rodrigues"` and `git config user.email ronamaria15@gmail.com`. The `commit-email` check enforces this.

## Phone approval

The gate only merges, and it does the merge itself. To merge a pull request:

1. Call `request_approval` with the type `merge_pr`, the target `owner/repo#number`, and the params `{"commit": "<full id of the newest commit>"}`.
2. Tell the owner in one short message what to approve, and end your turn. Do not sleep, schedule check-ins, or call `check_approval` again and again: nothing depends on you staying.
3. Call `check_approval` once, and only when the owner writes again or something else wakes the session, such as a GitHub event for that pull request. If it is still pending, say so and end your turn again.

Never merge yourself, and do not start work that depends on the merge until `check_approval` says `merged`. Pending, denied, expired, an error, or no answer all mean no. If anything changes, ask again.

Before you delete data, deploy in any way other than a merge, or send anything outside this project, ask the owner in the chat with the exact action, and end your turn. Do exactly what the owner said yes to. No answer means no. The gate refuses such requests.

Pushing a task branch and opening its PR do not need this. An approval does not lift the limits under "Unattended runs". GitHub enforces it for merges into `main` (task 3.3). Nothing enforces the rest, so follow it yourself.

## Unattended runs

- If one of your PRs is still open, work on that PR (failing tests, review comments) or stop. Do not start another task.
- Skip tasks marked **Owner**, and anything that depends on one that isn't done.
- Never merge a PR, push to `main`, approve a gate request, or change repository settings.
- If you are blocked or a task is unclear, say what you need in the PR and stop. Do not guess.
- In the PR, say what you tested and what you did not. Tick the task in `docs/TASKS.md` in the same PR.
