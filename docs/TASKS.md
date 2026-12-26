# Tasks

Work from top to bottom, one task per PR. **Owner** marks steps only the owner can do. The rules for working on these are in `CLAUDE.md`.

## Milestone 1: A safe pipeline

- [x] **1.1 Owner: review and merge PR #6** (single-use approvals; the executor runs only the approved command).
- [ ] **1.2 Owner: protect `main`.** Require a pull request and the `test` check before merging. Private repositories may need a paid GitHub plan for this.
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
- [ ] **2.5a Owner: connect Cloudflare to this repository.** Follow Parts 1 to 7 of [SETUP.md](SETUP.md): two-factor sign-in on, preview builds off, and `npm run deploy` as the deploy command. Add the secrets in Cloudflare's dashboard, never in chat, the repo, or a Claude environment.
  - Needs: 2.5
- [ ] **2.5b Approve on a page that shows the whole action.** Follow ADR 0009. The page opens from a signed link.
  - Done when: the page shows everything the executor would run, and Approve and Deny work once, before expiry. A forged, expired, or reused link is refused and logged. Hostile text in a request is shown as text and never runs. The view link alone cannot approve.
  - Needs: 2.5
- [ ] **2.5c Alert the owner's phone through Chrome.** Follow ADR 0009. Start with a trial that sends one harmless alert to the owner's phone, as its own PR. Build the rest only if it arrives.
  - Done when: only `OWNER_CREDENTIAL` can set up a phone, one phone is active at a time, a replaced phone is told, and changing the secret disconnects it. The encryption passes the example in RFC 8291. The gate sends only to allowed push hosts. A failed alert is reported and never goes to ntfy instead. Old databases upgrade. SETUP.md has the owner's steps.
  - Needs: 2.5b
- [ ] **2.6 Owner: test on a real phone.** Follow Part 8 of [SETUP.md](SETUP.md). Approve one request, deny one, and let one expire. Check that the notification shows the real command.
  - Needs: 2.5a, with the database attacks refused by the deployed Worker, and 2.5c

## Milestone 3: The first real gated action

- [ ] **3.1 Merge a PR only after phone approval.** The Claude session asks and waits. It then gives the request id and hash to a GitHub Action, which spends the approval and merges.
  - Done when: the approval names the repository, PR number, and exact commit. A new commit after approval causes a refusal. Deny, timeout, and an unreachable gate all leave the PR unmerged.
  - The Action itself checks that the approved action names this repository, PR, and commit. It never trusts the session for that.
  - A merge made with GitHub's built-in token starts no workflow, so the health check would not run (ADR 0008).
  - The workflow and its merge credential must be out of reach of the PR being merged.
  - Needs: 2.6, 1.2, and the owner's choice of how to stop Claude's own GitHub access from merging (ADR 0005)
- [ ] **3.2 Owner: try it on a harmless PR**, then decide whether it replaces tapping Merge.

## Later

Not ready to start. Each needs its own design first; see the phases in `README.md`.

- Nightly dependency upgrades that wait for morning approval
- Policy rules for what needs approval
- A queue for several requests at once
- Second-person sign-off
