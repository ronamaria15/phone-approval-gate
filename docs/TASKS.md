# Tasks

Work from top to bottom, one task per PR. **Owner** marks steps only the owner can do. The rules for working on these are in `CLAUDE.md`.

## Milestone 1: A safe pipeline

- [ ] **1.1 Owner: review and merge PR #6** (single-use approvals; the executor runs only the approved command).
- [ ] **1.2 Owner: protect `main`.** Require a pull request and the `test` check before merging. Private repositories may need a paid GitHub plan for this.
- [ ] **1.3 Test the MCP server end to end.** The tools are untested through the real server process.
  - Done when: a test starts the built server, calls `request_approval` and `check_approval` over stdio, and sends a signed decision to its webhook. The server refuses to start without a valid `WEBHOOK_SECRET`.
  - Needs: 1.1

## Milestone 2: Buttons that work from anywhere

- [ ] **2.1 Compare hosting options in an ADR.** The server uses a SQLite file, a local MCP connection, and an executor that opens the same file. The options differ in how much of that must change:
  - A small always-on server with a disk keeps SQLite and most of the code. It needs upkeep and may cost a little each month.
  - Cloudflare Workers needs less upkeep, but has no local disk, so storage must move to D1 or Durable Objects.
  - Done when: the ADR compares current prices, the code changes needed, and how secrets are stored, and recommends one. Status is `Proposed`.
  - Needs: 1.1
- [ ] **2.2 Owner: choose the host**, create the account, and save its key in the environment's settings (never in chat or in the repo).
- [ ] **2.3 Let remote agents and executors use the gate over HTTPS.**
  - Done when: a remote caller can request, check, and spend an approval. Requesting and spending use separate credentials, and neither can approve. Two simultaneous attempts to spend one approval give exactly one success. Missing or wrong credentials are refused and logged.
  - Needs: 2.2
- [ ] **2.4 Limit abuse of the public address.**
  - Done when: repeated bad requests are rate limited, oversized requests are refused, and tests cover both.
  - Needs: 2.3
- [ ] **2.5 Deploy automatically when `main` changes.**
  - Done when: a merge deploys only after tests pass, a failed health check is reported, and going back to the previous version is documented.
  - Needs: 2.4
- [ ] **2.6 Owner: test on a real phone.** Approve one request, deny one, and let one expire. Check that the notification shows the real command.

## Milestone 3: The first real gated action

- [ ] **3.1 Merge a PR only after phone approval.** A GitHub Action asks, waits, and merges.
  - Done when: the approval names the repository, PR number, and exact commit. A new commit after approval causes a refusal. Deny, timeout, and an unreachable gate all leave the PR unmerged.
  - The workflow and its merge credential must be out of reach of the PR being merged.
  - Needs: 2.6
- [ ] **3.2 Owner: try it on a harmless PR**, then decide whether it replaces tapping Merge.

## Later

Not ready to start. Each needs its own design first; see the phases in `README.md`.

- Nightly dependency upgrades that wait for morning approval
- Policy rules for what needs approval
- A queue for several requests at once
- Second-person sign-off
