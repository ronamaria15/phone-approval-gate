# 0013: A "phone approval" check on pull requests

- **Status:** Accepted when the owner merges this
- **Date:** 2026-12-27
- **Replaces:** the part of ADR 0005 in which a GitHub Action spends the approval and merges

## Context

Task 3.1 planned a GitHub Action that spends an approval and then merges. It needed a merge credential and the spend credential in GitHub, both out of reach of the pull request being merged.

The owner proposed something simpler: a check on the pull request that fails until they approve on their phone. The owner also decided to keep this repository private and on the free plan for now, and to use the gate there even though GitHub does not enforce it. They want to make it public later.

Facts marked [S] come from summaries of GitHub's documentation, found by search on 2026-12-27. "Measured" means in Cloudflare's local simulator.

## Decision

1. **The gate itself writes the check, through its own GitHub App.** Users and OAuth apps cannot create check runs; only GitHub Apps can [S: [check runs](https://docs.github.com/en/rest/guides/using-the-rest-api-to-interact-with-checks)]. An older commit status would not do, because anyone with write access can set one [S: [protected branches](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-protected-branches/about-protected-branches)].
2. **The App may write checks and read pull requests, and nothing else.** It cannot change code or merge. It is installed on chosen repositories only, and the gate also has its own list of them.
3. **GitHub tells the gate about each new pull request and each new commit**, in a signed webhook. The gate then puts a failing check, `phone approval`, on that commit. So it is red even if the agent never asks. The webhook sends no alert to the phone; only a request does. Otherwise every push would ring.
4. **The agent asks with the type `merge_pr`, the repository, the pull request's number, and the full commit id.** The gate asks GitHub whether that pull request is open, goes into `main`, and has that commit as its newest. If not, or if GitHub does not answer, it refuses. The facts on the approval page come from GitHub. The agent's own words stay in their own box.
5. **On approval, the gate checks those facts again, spends the approval, and turns the check on that commit green.** The spend and its log entry are saved before GitHub is called. If that call fails, the gate tries the same call again a few times. After that the check stays red, and the owner is asked again.
6. **Everything else leaves it red:** denied, expired, a newer commit, a changed target branch, an error, or a gate that does not answer. A missing check is not an approval either.
7. **The owner still presses Merge.** Claude does not merge, as `CLAUDE.md` says.

## What this does not do yet

**On this private repository, GitHub does not stop a merge while the check is red.** Requiring a check there needs GitHub Pro (GitHub's own answer on 2026-12-27: "Upgrade to GitHub Pro or make this repository public"). Until then the check is a signal, and rule 2 of `CLAUDE.md` is not met for merges. The owner accepted that for now. Nothing in the docs or on the page may call it protection.

Once the repository is public or on Pro, a rule on `main` must:

- require a pull request, `test`, and `phone approval`;
- accept `phone approval` only from the gate's App. Otherwise a workflow added in the pull request could make a check with the same name, because GitHub Actions is an App too;
- allow nobody to go around it.

Then test the attack: Claude's own GitHub access must not be able to merge while the check is red, or to change the rule. ADR 0005 found that this access reported admin rights, so this may fail. If it does, that access has to be reduced first.

## Risks

- **The App's private key could turn any check green on the chosen repositories.** It stays in Cloudflare as a secret, and never goes to Claude, GitHub, or a chat. After a leak, the owner deletes the key in GitHub and makes a new one.
- **A phone may break the key.** GitHub gives a file of many lines. If they become one line, Cloudflare cannot read it (measured). The gate therefore rebuilds the lines before use, which works (measured).
- **Time limit.** Reading the key and signing took 0.84 ms on average, over 300 (measured), of the Free plan's 10 ms. The whole request has not been measured on Cloudflare.
- **A green check stays green on that commit.** It covers one action: merging that commit into `main`. Once merged, it cannot be merged again. A pull request that was approved and then left open can still be merged later. The owner can close it to prevent that.
- **The same commit can be in two pull requests.** Both would show green. Only those into `main` can be approved, so both would merge the same approved code.

## Alternatives considered

- **The Action that merges** (ADR 0005). Not chosen: it needs a merge credential and the spend credential in GitHub, which free private repositories protect poorly, and a merge with the built-in token starts no workflow.
- **A workflow that fails until it sees an approval.** Not chosen: a pull request can change its own workflows, and waiting costs paid minutes.
- **A check that appears only when the agent asks.** Simpler, with no webhook. Not chosen: an agent that never asks would leave no red mark.
- **The gate merges after approval.** One tap less. Not chosen now: its key could then change code. It can be decided later.
