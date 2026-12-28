# 0015: When `main` has moved, the agent updates the pull request

- **Status:** Accepted when the owner merges this
- **Date:** 2026-12-28

## Context

The gate takes the files of a merge from GitHub's own trial merge, and uses that trial only if it is based on the newest `main` (ADR 0014). An older one would undo what was merged since.

After the first real merge, on 2026-12-27, GitHub still showed another open pull request with its old trial, called it mergeable, and had not made a new one more than a minute later (measured). So after each merge, the gate refused every other open pull request, and only said that GitHub "has not finished checking for conflicts". Asking again did not help. After `main` was merged into the branch, the gate accepted it.

## Decision

1. **The gate still refuses.** It waits as long as before, because GitHub may make the new trial in time.
2. **The reason says what to do:** merge `main` into the branch, wait for the checks, and ask again. A trial that is not there yet keeps its old reason.

The new commit needs its own checks and its own approval. That is the point: the checks then ran on the code together with the newest `main`.

## Alternatives considered

- **The gate updates the branch itself.** Rejected: that is a new commit, which the owner has not approved, and the App would need to write to pull requests.
- **The gate works out the merged files itself.** Rejected for now: it could merge a combination that no check has tested, and finding conflicts is hard to get right.
- **Using the old trial.** Rejected: it would undo newer changes.
