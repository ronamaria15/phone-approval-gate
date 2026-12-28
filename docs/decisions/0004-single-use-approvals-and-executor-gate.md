# 0004: Single-use approvals and an executor gate

- **Status:** Accepted. The executor now asks the gate over HTTPS (ADR 0006), and ADR 0018 removes the way through a shared file. ADR 0019 removes the executor: the gate itself is the code that acts (points 2, 5, and 6).
- **Date:** 2026-12-21

## Context

Until now, an approval could be checked any number of times, and nothing actually stopped an action from running without one. The agent could ignore the answer from `check_approval`. The gate needs a step that performs the action and refuses unless the approval is valid right then.

## Decision

1. **Approvals are single-use.** A new `consumed_at` column records when an approval was spent. The database refuses to set it twice (trigger), so two attempts cannot both succeed.
2. **An executor performs gated actions.** `runGated` consumes the approval first, and only then runs the command. If consumption is refused, the command is not started. The executor exits with code `2` and the reason on stderr.
3. **An approval is valid only while it is unexpired.** Consumption checks `expires_at` as well as status and hash.
4. **An approval is spent even if the action then fails.** Retrying needs a fresh approval. A failed action may have partly happened, so re-running it on an old yes is the unsafe choice.
5. **The command comes from the approval, never from the caller.** The executor takes only a request id and hash, then runs the approved `params.command` and `params.args` without a shell. An approval with no command is refused as `no_command` and is not spent.
6. **The owner sees the real command.** The phone shows it above the agent's summary, with unusual characters escaped. A command too long to show in full is rejected when it is requested.
7. **Every consumption and refusal is logged** with its reason.

The executor exits with the command's own exit code when it runs, so a workflow step stops on failure in the usual way.

## Consequences

- An unapproved, denied, expired, reused, or altered action cannot run through the executor.
- The executor needs access to the same database file as the server. Locally this is one machine; on a runner it means the gate and executor run in the same job, until hosting exists.
- The approval covers the command line, not everything it depends on. A script's contents, the working directory, and environment variables such as `PATH` can still change after approval. Running gated actions in a clean job the agent cannot modify closes that gap, and is part of the hosting step.
- The agent is still free to call the executor. The protection is that the executor, not the agent, decides.

## Alternatives considered

- **Take the command from the caller and compare it with the approval.** Rejected: reading it from the approval leaves nothing to compare or forget to compare. An earlier version of this change took the command from the caller and never compared it, so any approval could run any command.
- **Let the agent consume the approval itself.** Rejected: that moves the trust back to the agent.
- **Keep approvals reusable within a time window.** Rejected for the same reason as ADR 0001.
- **Refund the approval if the command fails.** Rejected: it would let a failed action be retried under an old yes.
