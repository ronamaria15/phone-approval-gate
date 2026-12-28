# 0014: How the gate merges

- **Status:** Accepted when the owner merges this. ADR 0017 removes the setting in point 12. ADR 0019 replaces point 3, and what points 1 and 11 say about other requests.
- **Date:** 2026-12-27
- **Changes:** points 7 and 9 of ADR 0013, for a merge whose answer was lost (point 16 below)

## Context

ADR 0013 decided that the gate merges a pull request, through its own GitHub App, right after the owner taps Approve. Building it (task 3.1) raised questions that it left open. This ADR answers them.

Facts marked [G] were read on 2026-12-27 in the source of GitHub's own documentation ([github/docs](https://github.com/github/docs)) or of its [API description](https://github.com/github/rest-api-description), because docs.github.com could not be opened from the build session. "Measured" means tried on 2026-12-27.

## Decision

### Which requests can merge

1. **Only a request that the gate itself checked with GitHub first.** The check and the request are saved together: a log entry `merge_ready` holds what GitHub said. Without that entry, nothing merges. So an approval of another type, or one asked for before the App's settings existed, is only an approval, as before.
2. **The request is strict.** Type `merge_pr`, target `owner/repo#14`, and exactly `{"commit": "<full id>"}`. The repository must be on the gate's list, and the name in the web address comes from that list, not from the agent. A commit id has 40 characters, or 64 in a repository that uses SHA-256, as this one does (measured).
3. **The two ways to use an approval exclude each other.** `/spend` refuses a request that the gate merges, with the reason `wrong_executor`, and the gate's merge refuses all others.
4. **Pull requests from forks are refused.** Strangers can open them, and the owner's repositories do not need them.

### Checks

5. **A check counts only if GitHub Actions reported it for exactly that commit, and its newest run succeeded.** Skipped, cancelled, and neutral do not count. GitHub Actions is app 15368 (measured on this repository's own checks). If there are more runs of one check than fit on a page of 100, the gate refuses.
6. **Each repository on the list names 1 to 10 checks.** One without checks is a wrong setting, because a forgotten name must not mean "no checks needed".

### What the log keeps

7. **The audit log is the only record of a merge.** `merge_ready`, then `consumed`, then `merge_ended` with the outcome. Database version 6 adds only an index that finds these entries and allows one of each kind for a request. The version before runs on a version 6 database without a change (measured), so going back stays safe.
8. **If there is no outcome, the gate says what it can know.** For 60 seconds after the approval, the merge "is still running". After that, no merge can begin. If the approval was never spent, there was no merge. If it was, the outcome is "not known", and the owner is told to look at GitHub.
9. **Nothing starts a merge except the answer that was just recorded.** That happens once for a request. Opening the page, a second press, and a restart start nothing.

### Time

10. **A merge takes at most 26 seconds,** because the page waits 30. Up to 14 are for the checks before the spend, and 4 for each call. If the phone goes away, the gate still finishes.

### Settings

11. **Five settings, all or none:** `GITHUB_APP_ID`, `GITHUB_APP_PRIVATE_KEY`, `MERGE_REPOS`, `MERGE_NAME`, `MERGE_EMAIL`. A wrong or missing one stops only merging. `/health` then says `"merging": "off, because a setting is missing or wrong"`, and only the Worker's log names the setting.
12. **Merging needs `ALERTS=chrome`.** An ntfy message has no room to show what GitHub says and that Approve merges, and whoever knows the topic could then change `main`.

### What the owner and the agent see

13. **The page adds what GitHub said to the first box,** each line named as GitHub's, with unusual characters escaped, because others can write a title.
14. **The merge commit's message has only the number and the request's id.** The title is left out: its author could close issues or skip a deploy with words like `[skip ci]`.
15. **`check_approval` adds `merge`** with `merged`, `running`, `not_merged` and a reason, or `unknown`. All reasons are the gate's own words, with at most a status number from GitHub.
16. **"Not merged" is said only when it is certain.** If GitHub's answer to the last call, the one that moves `main`, is lost, the gate looks once whether `main` has the commit. If it does, the outcome is "merged". If it does not, or GitHub does not answer that either, the outcome is "not known", because the call may only be late. The outcome is saved for good, so a wrong one could never be corrected.

## Limits and risks

- **Anyone with write access can fake a check, for any commit.** A pull request can change its own checks, because its workflows are part of it. A workflow on any other branch can do it too: if its token has `checks: write`, it can create a check run ([GitHub's documentation](https://docs.github.com/en/actions/concepts/security/github_token), checked 2026-12-27 in [its source](https://github.com/github/docs/blob/main/content/actions/concepts/security/github_token.md)) with the name that the gate looks for, marked as passed, for any commit. GitHub Actions is then the app that reported it, and the newest run wins, so the gate accepts it, even over a real failure. We did not try this. On the free plan it adds no power today, because write access is already enough to merge around the gate. **It matters once task 3.3 makes the gate the only way into `main`.** From then on, "Checks passed" on the phone does not prove that the tests ran, and it is never a review.
- **The branch must be called `main`,** in every repository on the list.
- **The API version is fixed** to 2022-11-28. GitHub supports a version for at least 24 months after the next one [G], which came out on 2026-03-10. After that, GitHub would refuse, so the gate would stop merging until it is updated.
- **If the answer to the last call is lost, the change can still arrive after the gate looked.** The gate then says "not known", and to look at the pull request first, even if the call never arrives. Nothing corrects that entry later. A new request cannot merge the same commit twice, because the gate refuses a commit that `main` already has.
- **Whoever has `REQUEST_CREDENTIAL` can still make the gate call GitHub.** Past the limit on new requests (ADR 0007), the gate refuses before it asks GitHub. But a pull request that is not ready creates no request, so it does not count towards that limit. Many such attempts could use up the calls that GitHub allows the App, and then nothing merges until GitHub allows more. Nothing can merge wrongly because of it. Replace the credential.
- **Refusals before the owner is asked are counted, not listed,** as `merge_not_possible`, because no request exists yet. The Worker's log has the reason.
- Reading the key and signing took 0.67 ms on average, over 300 (measured on the build machine, not on Cloudflare), of the Free plan's 10 ms.

## Alternatives considered

- **A new table for merges.** Rejected: it would repeat the log, and the two could differ.
- **Answering the phone at once and merging afterwards.** Rejected: the owner would have to look again to learn how it ended.
- **Working out an unknown outcome later by asking GitHub again.** Not built: the owner can see it on GitHub, and it is rare.
- **Letting the settings name another app for a check.** Not built: nothing needs it yet.
