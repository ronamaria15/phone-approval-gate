# 0002: Idempotency keys for approval requests

- **Status:** Accepted
- **Date:** 2026-12-20

## Context

Agents retry. A network failure between the agent and the approval server can leave the agent unsure whether its request arrived. If it sends the request again, each copy would create a new pending request and send another phone notification, and the owner would have to answer the same question twice.

ADR 0001 says decided requests are never reused, so a retry must not inherit an old decision. But a retry *within the same attempt* should not create a second question either.

## Decision

`request_approval` accepts an optional `idempotency_key`, chosen by the agent for one logical attempt.

- **Same key, same action:** the server returns the existing request, with its current status, and sends no new notification. This covers network retries.
- **Same key, different action:** the server rejects the call. A key that is reused for different parameters is a bug in the agent, and silently returning the wrong request would be dangerous.
- **No key:** every call creates a new request and sends a notification, as before.

A reused request is the same request, so its decision applies to it. This is different from ADR 0001: a new attempt with a new key, or no key, is a new question and starts pending.

## Consequences

- **Retries are safe.** A flaky connection can't flood the owner's phone.
- **Agents must generate keys.** Recommended format: a UUID per logical action, kept across retries.
- **Keys are scoped to the store.** They are not global across restarts until the store is persisted (planned with the audit log).

## Alternatives considered

- **Deduplicate by hash alone.** Rejected. Identical actions can be legitimately requested twice on different days, and this would reintroduce the reuse ADR 0001 forbids.
- **Deduplicate all pending requests with the same hash.** Deferred. The owner chose to be notified every time, so this would hide requests from them.
