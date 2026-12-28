# 0003: SQLite persistence, an append-only audit log, and users

- **Status:** Accepted. ADR 0018 removes the SQLite file (points 1 and 5). The tables and their rules stay.
- **Date:** 2026-12-20

## Context

Requests and decisions lived in memory, so a restart lost them. Approvals also had no record of who made them. Before more than one person can approve (phase 5), the audit trail has to name the approver.

## Decision

1. **SQLite file storage** using Node's built-in `node:sqlite`, so no new dependency. The path comes from `DB_PATH`.
2. **Three tables:**
   - `users`: people who can approve. The owner is seeded at startup from `OWNER_ID`.
   - `requests`: the current state of each request. `approver_id` references `users.id`.
   - `events`: the audit log. One row per thing that happened, with `actor_id` referencing `users.id` when a person did it.
3. **The database enforces the rules, not just the code:**
   - `events` rows cannot be updated or deleted (triggers abort the statement).
   - A decided request cannot change its status again (trigger).
   - A decision is recorded only while the request is pending and unexpired (`WHERE` clause).
   - `idempotency_key` is unique.
4. **Every check is logged.** `check_approval` writes a `checked` event with its result. This is more rows, but a complete record, and it shows what the agent asked and when.
5. **Schema versioning** with SQLite's `user_version`.

## Consequences

- Restarts no longer lose requests or decisions.
- Every decision names an approver, so multi-person approval can be added without changing the log.
- The log grows with every check. A retrying agent produces more rows; this is acceptable for now, and retention can be decided later.
- Approver identity is a user id, not a verified login. Verifying who pressed a button comes with per-approver links, planned for phase 5.

## Alternatives considered

- **`better-sqlite3`.** Mature, but adds a native dependency for no gain on this project.
- **Logging only requests and decisions.** Smaller, but it hides what the agent asked after a decision, which is the evidence an audit needs.
- **Editable audit rows.** Rejected: an audit log that can be edited doesn't prove anything.
