# 0001: Decided requests are never reused

- **Status:** Accepted
- **Date:** 2026-12-20

## Context

An agent may ask for approval of the same action more than once: it retries, or it asks again after a previous request was denied or approved and then used. The gate has to decide whether a later request can inherit an earlier decision.

Two different things could be reused:

1. **A decision** (approved or denied). If reused, an approval from yesterday could cover today's identical action, and a denial could block a legitimate request forever.
2. **A pending request**. Returning the existing pending request instead of creating a new one prevents duplicate notifications. This is a separate question, tracked as rule 1 in the README.

The owner has said their decisions may change from one day to the next, so a past answer should not silently bind a future one.

## Decision

A decided request is never reused.

- An approval does not carry over to a new request, even when the hash matches.
- A denial does not block a later request for the same action.
- Every new request starts as `pending` and needs its own decision.

Pending duplicates are **not** addressed by this decision. They are handled separately (rule 1) before notifications are added.

## Consequences

- **Safer by default.** A stale approval cannot authorize a repeated action.
- **More prompts.** An agent that repeats an approved action asks again. This is intentional for now.
- **Enforced by tests.** `src/test/approvals.test.ts` checks that approvals and denials are not reused.
- **Revisit later.** A short, explicit reuse window (for example, "same action approved within 10 minutes") could be added as a new decision, with its own ADR, if the extra prompts become a real problem.

## Alternatives considered

- **Reuse approvals within a time window.** Rejected for now. It reduces prompts, but it lets an old decision cover a new situation.
- **Reuse denials.** Rejected. A denial is a decision about one request; reusing it would block a legitimate retry without the owner's input.
