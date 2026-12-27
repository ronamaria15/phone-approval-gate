# 0013: The gate merges a pull request after phone approval

- **Status:** Accepted when the owner merges this
- **Date:** 2026-12-27
- **Replaces:** the part of ADR 0005 in which a GitHub Action spends the approval and merges

## Context

Task 3.1 planned a GitHub Action that spends an approval and then merges. It needed a merge credential and the spend credential in GitHub, both out of reach of the pull request being merged.

The owner wants one tap: Approve on the phone, and the merge happens. They also decided to keep this repository private and on the free plan for now, although GitHub then enforces nothing, and to make it public later.

Facts marked [S] come from summaries of GitHub's documentation, found by search on 2026-12-27. "Measured" means in Cloudflare's local simulator.

## Decision

1. **The gate merges, through its own GitHub App.** The code that performs the action is then the code that checks the approval (rule 2). No credential is kept in GitHub.
2. **The App may write contents, which merging needs** [S: [pull requests](https://docs.github.com/en/rest/pulls/pulls)], **and read pull requests and checks. Nothing else.** It is installed on chosen repositories only, and the gate also has its own list of them.
3. **The agent asks with the type `merge_pr`, the repository, the pull request's number, and the full commit id.** Before it alerts the phone, the gate asks GitHub whether that pull request is open, is not a draft, goes into `main`, has that commit as its newest, has no conflict, and has passed the checks that the gate's settings name (here `test` and `commit-email`). If not, or if GitHub does not answer, it refuses.
4. **The approval page shows the facts from GitHub:** the repository, number, title, commit, and how many files change, and that Approve **merges at once**, and deploys if the repository does that. The agent's own words stay in their own box.
5. **On approval, the gate checks those facts again, spends the approval, and merges.** The spend and its log entry are saved first.
6. **The gate writes the merge commit itself, with the owner's name and email** from its settings, as author and committer. Every commit must use the owner's email (`CLAUDE.md`), and GitHub's own merge would use the App's address. The steps:
   - GitHub prepares a test merge for each open pull request [S: [pull requests](https://docs.github.com/en/rest/pulls/pulls)]. The gate reads it, and refuses unless its parents are exactly the newest commit of `main` and the approved commit.
   - It creates a commit with the same files and the same two parents [S: [Git commits](https://docs.github.com/en/rest/git/commits)].
   - It moves `main` to that commit, without force. If `main` has moved meanwhile, GitHub refuses [S: [references](https://docs.github.com/en/rest/git/refs)], and the owner is asked again.
7. **If the answer to that last call is lost, the gate asks GitHub whether `main` contains the approved commit,** and records that. If it was not, nothing is tried again, and the owner is asked again.
8. **Everything else means no merge:** denied, expired, a newer commit, a changed target branch, a failed check, an error, or a gate that does not answer.
9. **The page says how it ended:** merged, or not merged and why. The agent sees the same from `check_approval`.
10. **Claude still never merges.** It asks, and the gate merges.

## What this does not do yet

**On this private repository, nothing stops a merge that goes around the gate.** A rule on `main` needs GitHub Pro or a public repository [S: [rulesets](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-rulesets/creating-rulesets-for-a-repository)]. Until then, Claude's own access could still merge directly, and only its instructions tell it not to. The owner accepted that for now.

Once the repository is public or on Pro, a rule on `main` must let only the gate's App update it [S: [available rules](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-rulesets/available-rules-for-rulesets)]. Then every merge needs a phone approval. In an emergency the owner turns the rule off.

Then test the attack: Claude's own GitHub access must not be able to merge, or to change the rule. ADR 0005 found that this access reported admin rights, so this may fail. If it does, that access has to be reduced first.

## Risks

- **The App's private key can change code on the chosen repositories,** and `main` here deploys the gate itself. This is the price of one tap. The key stays in Cloudflare as a secret, and never goes to Claude, GitHub, or a chat. For each merge the gate asks GitHub for a short-lived token for that one repository. After a leak, the owner deletes the key in GitHub.
- **One tap also deploys.** There is no second look after Approve. The page says so, and the one-second wait from ADR 0012 applies.
- **GitHub must show the pull request as merged by itself,** once `main` contains its commit. GitHub does this for a merge pushed from a computer, but we found no page that promises it for this way. Task 3.2 checks it. If it does not, the code is still merged, and only the label is wrong.
- **These commits are not marked "Verified",** because GitHub signs only the merges it makes itself.
- **A pull request that changes `.github/workflows` may be refused,** because the App has no permission for workflows. That was not confirmed. The owner then merges it by hand, which is safer for such a change anyway.
- **A phone may break the key.** GitHub gives a file of many lines. If they become one line, Cloudflare cannot read it (measured). The gate therefore rebuilds the lines before use, which works (measured).
- **Time limit.** Reading the key and signing took 0.84 ms on average, over 300 (measured), of the Free plan's 10 ms. The whole request has not been measured on Cloudflare.

## Alternatives considered

- **GitHub's normal merge call, with the App's address as the author.** Less code. Not chosen: the owner wants their own email on every merge, and it would need an exception in the `commit-email` check.
- **A check that turns green on approval.** Its key could not change code. Not chosen: without enforcement the owner would tap twice, Approve and then Merge.
- **The same check with GitHub's own auto-merge.** Not chosen now: it makes sense only when GitHub requires the check, which needs Pro or a public repository. It could replace this later, so that the gate's key no longer changes code.
- **The Action that merges** (ADR 0005). Not chosen: it needs a merge credential and the spend credential in GitHub, which free private repositories protect poorly, and a merge with the built-in token starts no workflow.
