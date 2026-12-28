# Tasks

Work from top to bottom, one task per PR. **Owner** marks steps only the owner can do. The rules for working on these are in `CLAUDE.md`.

## Milestone 1: A safe pipeline

- [x] **1.1 Owner: review and merge PR #6** (single-use approvals; the executor runs only the approved command).
- [x] **1.2 Owner: protect `main`.** Done by task 3.3. Require a pull request and the `test` check before merging. Private repositories may need a paid GitHub plan for this.
- [x] **1.3 Test the MCP server end to end.** The tools are untested through the real server process.
  - Done when: a test starts the built server, calls `request_approval` and `check_approval` over stdio, and sends a signed decision to its webhook. The server refuses to start without a valid `WEBHOOK_SECRET`.
  - Needs: 1.1

## Milestone 2: Buttons that work from anywhere

- [x] **2.1 Compare hosting options in an ADR.** The server uses a SQLite file, a local MCP connection, and an executor that opens the same file. The options differ in how much of that must change:
  - A small always-on server with a disk keeps SQLite and most of the code. It needs upkeep and may cost a little each month.
  - Cloudflare Workers needs less upkeep, but has no local disk, so storage must move to D1 or Durable Objects.
  - Done when: the ADR compares current prices, the code changes needed, and how secrets are stored, and recommends one. Status is `Proposed`.
  - Needs: 1.1
- [x] **2.2 Owner: choose the host and create the account.** Cloudflare, on the Free plan (ADR 0005). Do not create a key: a Claude session that holds one could approve its own requests.
- [x] **2.2a Store requests and decisions on Cloudflare.** Follow ADR 0005: a database interface, with one adapter for the SQLite file and one for a Durable Object, and a Worker that receives the phone's decisions.
  - Done when: the same store tests, including the attacks, pass on both adapters, with Cloudflare's local simulator for the Durable Object. A signed decision sent to the Worker is stored, and a forged one is refused and logged. Each change and its audit event are saved together or not at all. The shipped migrations are unchanged, and a test shows that both databases have the same tables and triggers.
  - Needs: 2.2
- [x] **2.3 Let remote agents and executors use the gate over HTTPS.**
  - Done when: a remote caller can request, check, and spend an approval. Requesting and spending use separate credentials, and neither can approve. Two simultaneous attempts to spend one approval give exactly one success. Missing or wrong credentials are refused and logged.
  - Needs: 2.2a
- [x] **2.4 Limit abuse of the public address.**
  - Done when: repeated bad requests are rate limited, oversized requests are refused, and tests cover both.
  - Needs: 2.3
- [x] **2.5 Deploy automatically when `main` changes.**
  - Done when: a merge deploys only after tests pass, a failed health check is reported, and going back to the previous version is documented. A check can run the database attacks against the deployed Worker, using a separate test object.
  - Needs: 2.4
- [x] **2.5a Owner: connect Cloudflare to this repository.** Follow Parts 1 to 7 of [SETUP.md](SETUP.md): two-factor sign-in on, preview builds off, and `npm run deploy` as the deploy command. Add the secrets in Cloudflare's dashboard, never in chat, the repo, or a Claude environment.
  - Needs: 2.5
- [x] **2.5b Try one alert through Chrome.** Follow ADR 0009. A small trial page, on the live gate, that sends one fixed alert to the phone that opened it.
  - Done when: only `OWNER_CREDENTIAL` can send it, after a short delay so the screen can be off. The alert says only that it is a test, and holds nothing from a request and no link that can approve. A wrong secret is refused, logged, and counted. The page shows the push host's name, and any refusal. ADR 0009 point 11 (allowed hosts) and the throwaway key in point 14 apply. Without the secret, only this page is closed and everything else works as before. SETUP.md has the owner's steps, and its Part 8 says that task 2.6 now waits for Chrome.
  - Needs: 2.5a
- [x] **2.5c Owner: try the alert.** Test with the screen off, on mobile data, and with battery saver on. Write in this file whether each arrived, how fast, and the push host the page showed. If none arrive, stop here and choose another way (ADR 0009). If only some do, write down whether to go on.
  - **Result:** on 2026-12-26 the owner reported that the test alert arrived. The push host was `fcm.googleapis.com`, because the gate sends to no other. How long it took, and whether the screen was off, were not reported. The tests on mobile data and with battery saver on were not done: the owner decided to go on without them.
  - Needs: 2.5b
- [x] **2.5d Set up one phone.** Follow ADR 0009, points 5 to 8 and 14. This replaces the trial page. ntfy still sends the alerts.
  - Done when: only `OWNER_CREDENTIAL` can set up a phone, a wrong one is refused, logged, and counted, and one is active at a time, even with simultaneous setups. The setups are listed after the secret is entered. Signatures from a replaced phone, or from before the secret changed, are refused and logged. The table of setups cannot be changed or deleted from. Old databases upgrade.
  - Needs: 2.5c, with alerts that arrived or the owner's decision to go on
- [x] **2.5e Send real alerts, and approve on the page.** Follow ADR 0009, points 1 to 4 and 9 to 13.
  - Done when: the page shows everything the executor would run, and Approve and Deny each work once, before expiry. Opening the page decides nothing. Forged, expired, and reused signatures are refused and logged. Hostile text is shown as text, checked in a real browser. The encryption passes the example in RFC 8291, and the largest alert fits. A failed alert is reported in fixed words and never goes to ntfy. Until the owner chooses Chrome, ntfy works as before. SETUP.md is rewritten for Chrome, including what to do after a leak.
  - Needs: 2.5d
- [x] **2.6 Owner: test on a real phone.** Follow [SETUP.md](SETUP.md) to choose Chrome, then approve one request, deny one, and let one expire. Check that the page shows the real command.
  - Needs: 2.5e, with the database attacks refused by the deployed Worker

## Milestone 3: The first real gated action

- [x] **3.1 Merge a pull request when the owner approves it.** Follow ADR 0013. The gate's own GitHub App merges, right after the owner taps Approve.
  - Done when, against a stand-in for GitHub: one approval merges exactly that repository, pull request, and commit, once, and the page says so. Deny, timeout, a newer commit, a changed target branch, a failed or missing check, a draft, a repository that is not on the list, and an unreachable GitHub or gate all leave it unmerged. A lost answer never merges twice. A private key whose lines were joined still works. Without the App's settings, the gate works as before. The merge commit has the owner's email as author and committer, exactly the approved commit and the newest `main` as parents, and passes the unchanged `commit-email` check. SETUP.md has the owner's steps, from a phone, and says that a private repository on the free plan does not stop a merge around the gate.
  - Needs: 2.6
- [x] **3.2 Owner: create the GitHub App**, add its settings in Cloudflare, as in Part 9 of [SETUP.md](SETUP.md), and try it on harmless PRs: approve one, deny one, and push a new commit before answering a third.
  - Needs: 3.1
- [x] **3.2a Say what to do when `main` has moved.** Found while trying 3.2: after one merge, GitHub can keep showing the other pull requests with a trial merge on the older `main`, so the gate refused them without saying how to go on.
  - Done when: such a pull request is still refused, before the owner is asked and after Approve, and the reason says to merge `main` into the branch, wait for the checks, and ask again. SETUP.md lists the reason.
  - Needs: 3.2
- [x] **3.3 Owner: make GitHub enforce it.** Make the repository public or choose GitHub Pro, then add the rule on `main` from ADR 0013. This also covers task 1.2. Afterwards Claude tests that its own access cannot merge.
  - Tested 2026-12-28 from a Claude cloud session: GitHub's rule refused a merge through the API and a push to `main`. Saving the rule, and moving `main` through the API, were refused by the session's own proxy, not by GitHub: the access itself reports admin rights.
  - Needs: 3.2

## Milestone 4: Only what is used

Decided by the owner on 2026-12-28: remove what the live gate does not use, so that the code is simpler and the README says exactly what it can do.

For every task from 4.1 on:

- The approval rules, the audit log, the existing data, and the phone's registration stay as they are, and no shipped migration changes. A test that covers a rule may go only if the rule goes, or if the same case is tested against the Worker first.
- The owner deletes no setting in Cloudflare before task 4.5.
- **After each deploy, before the next task starts:** the Health workflow passed, and one merge request was opened on the phone and denied. A pull request that changes only a document is enough for this, and it is closed afterwards. The owner confirms the check in the session that starts the next task. If that fails, or a later merge fails because of the gate, the owner goes back to the previous version in Cloudflare, and the fix is merged through that version. Only if that fails too, the owner turns the GitHub rule off, merges, and turns it on again. The PR of each task repeats these steps.

- [x] **4.0 Make the approval page nicer, and let it close itself.** Asked for by the owner on 2026-12-28, to be done before 4.1. Only the page changes (`src/approve-page.ts`), and what the gate tells it about a merge: what is signed, checked, and recorded stays the same.
  - Done when: on a phone, the page looks like a clean, modern card, in light and dark mode, with large Approve and Deny buttons and a result that is clear at a glance (green for approved or merged, red for denied, amber for not merged, not known, or an error), and never by color alone. What would be approved comes first, all of it is visible without a tap, and the agent's own words stay marked as the agent's. Text from the request can still not hide, look like a line of its own, or look like part of the page.
  - Done when: after the owner's own press is recorded, and the result is final and clear (denied, approved without a merge, or merged), the page counts down 10 seconds, with a "Keep open" button, and then closes. It never closes, and shows no countdown, if the merge did not happen, is running, or is not known, if anything went wrong, if another request is waiting or gets opened, or if an old request was only looked at. If the browser does not let the page close itself, it says that the owner can close it.
  - Done when: the one-second wait, the limits against other sites (the headers and the content rules), and all their tests are unchanged.
  - Added by the owner on 2026-12-28: for a merge, the page starts with what the owner reads first: a heading such as "Merge pull request #12 into main", then the repository, the title from GitHub, and the files and checks. The exact type, target, and full params follow under their own heading, still visible without a tap. The heading comes from what is approved and from GitHub's answer, never from the agent's words, and only for a request that the gate itself would merge.
  - Added by the owner on 2026-12-28: for such a merge, a link that looks like a button, "Ask Claude about this", opens the Claude app (or claude.ai) with a new session on that repository and a question already filled in, so that the owner can ask what the change does. It uses the owner's own Claude plan. The gate itself calls no AI and gets no answer back, and the link holds no signature, no request id, and no text written by the agent or by the author of the pull request. The page says that the answer can be wrong and approves nothing.
- [x] **4.1 Remove ntfy.** Chrome is the only way that alerts go.
  - Done when: the Health workflow fails if `/health` says that merging is off, and passes if merging was never set up. This comes first, in a commit of its own.
  - Done when: no code sends to ntfy or accepts a decision that names no phone setup, and a test shows that such a decision is refused even with a valid signature, and that a phone's signature in an address is still refused. `ALERTS` and the `NTFY_` settings are not read, so the gate works the same with or without them. `OWNER_CREDENTIAL` is required, and without it the gate refuses everything. What `notify.test.ts` proves about hidden characters, exact fields, and long targets is tested on `/approve/show` before that file goes. SETUP.md has no ntfy steps. An ADR records the decision and what changes when going back to an older version.
  - Needs: 3.3, 4.0
- [x] **4.2 Remove the local server and its database file.** The Worker is the only gate.
  - Done when: `src/server.ts`, the local webhook server, the SQLite file adapter, and the executor's local mode are gone. Each rule that was tested only there is tested against the Durable Object. The upgrade tests start a Durable Object from frozen copies of the SQL exactly as shipped, for each version that `src/durable-db.ts` can upgrade from, and end with the same schema as a new one. In `CLAUDE.md`, the rule about stdout goes with the server, and the rule about migrations names the file they are in now.
  - Needs: 4.1
- [x] **4.3 Accept only merges, and remove the command runner.** The gate then takes only requests that it carries out itself, so rule 2 holds for every request.
  - Done when: a request of any type but `merge_pr` is refused before the owner is asked, with a reason that says so, and so is every request while merging is off. `/spend`, `SPEND_CREDENTIAL`, and the executor are gone, and the gate works with or without that setting. A caller with the old credential is refused at every address.
  - Done when: an approval for a merge is still spent once. The attack check on the live gate keeps all its attacks; those about spending use the merge's own way to spend, on a made-up request. The store tests for reuse, expiry, a wrong hash, and two spends at once move to it too. A request without a `merge_ready` entry, whatever its type, stays in the log and can be read or denied. `/decide` refuses and logs its approval, even with a valid signature, and `check_approval` never answers `approved` for it.
  - Done when: `OWNER_ID` and `OWNER_NAME` are not read. The approver stays `owner`, and a database that has another owner id still records decisions.
  - Done when: the page, the tool descriptions, and "Phone approval" in `CLAUDE.md` say that the gate only merges. For deleting data, deploying outside a merge, or sending something out, `CLAUDE.md` tells the agent to ask the owner in the chat and wait.
  - Added by the owner on 2026-12-28 ("I don't want Claude to wait for the approval and poll"). Done when: `CLAUDE.md`, the README's text for other repositories, and the tool descriptions say that the agent asks, tells the owner in one short message what to approve, and ends its turn. It calls `check_approval` once, only when the owner writes again or something else wakes the session. For other actions it asks in the chat and ends its turn. No answer still means no.
  - Needs: 4.2, and the owner's confirmation, written here with its date, that the gate refuses everything but merges, and that other actions are asked about in the chat. **Confirmed by the owner on 2026-12-28.**
- [ ] **4.4 Make the documents say only what the gate does.** Documents only.
  - Done when: the README describes only what works today, with every setting that is read and no other. The list of future ideas is gone, except for "Later" below. SETUP.md takes a new person from nothing to a working gate, without steps for older versions. It says which settings to put back before undoing 4.1 or 4.3 on `main`. The README's text for other repositories covers only merges, and the PR reminds the owner to update repositories that copied the old text.
  - Needs: 4.3
- [ ] **4.5 Owner: delete the settings that are not used,** after 4.4 is live and has merged one more pull request. Delete only `ALERTS`, `NTFY_TOPIC`, `NTFY_TOKEN`, `NTFY_SERVER`, `SPEND_CREDENTIAL`, `OWNER_ID`, and `OWNER_NAME`, those that exist. Never touch `WEBHOOK_SECRET` or `OWNER_CREDENTIAL`: changing either ends the phone's registration. Then check that `/health` says `ok` and that merging is on.
  - Needs: 4.4

## Later

Not ready to start. Each needs its own design first; see the phases in `README.md`.

- Nightly dependency upgrades that wait for morning approval
- Policy rules for what needs approval
- A queue for several requests at once
- Second-person sign-off
