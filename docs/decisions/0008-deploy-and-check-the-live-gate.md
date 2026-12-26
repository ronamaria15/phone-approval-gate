# 0008: Deploy from Cloudflare, and check the live gate from outside

- **Status:** Accepted
- **Date:** 2026-12-26

## Context

ADR 0005 decided that Cloudflare builds and deploys the gate itself when `main` changes. Task 2.5 has to settle what that ADR left open:

- how we know that the new version is really the one answering, and that it works
- where a failure is reported, so that an owner with only a phone sees it
- how to attack the live database without giving anyone a way into the real one

Tests on our own machines cannot answer the last one. They use Cloudflare's local simulator, and its documentation does not promise that the database rules (triggers) work the same on the live service.

Facts marked [CF] and [GH] were read on 2026-12-26 in the source of [Cloudflare's](https://github.com/cloudflare/cloudflare-docs) and [GitHub's](https://github.com/github/docs) documentation. Each link goes to the published page. "Measured" means in the local simulator.

## Decision

### Deploying

1. **`npm run deploy` runs `npm test && wrangler deploy`.** If a test fails, nothing is uploaded, and the version that was running keeps running. A test proves this with a test command that fails on purpose.
2. **`wrangler.jsonc` holds the settings, and the tests read the same file.** So the simulator and Cloudflare cannot be given different ones.
3. **The upload is exactly the file that was tested.** `no_bundle` uploads `dist/bundled/worker.js` as it is, and `find_additional_modules: false` keeps the test Worker beside it out ([configuration](https://developers.cloudflare.com/workers/wrangler/configuration/) [CF]). A test compares the two files.
4. **A deploy keeps the data and the settings.** `keep_vars` keeps variables set in the dashboard, and deploys never delete secrets. The Durable Object classes are declared with `exports`. There, data is deleted only if an entry says `"state": "deleted"` ([class exports](https://developers.cloudflare.com/durable-objects/reference/durable-objects-migrations/) [CF]). A test fails if either entry gets a state.
5. **Each version knows its commit.** The deploy passes it as the variable `GATE_COMMIT`, so the tested file does not change. `npm run deploy` stops if there is no commit to pass.
6. **Two Cloudflare defaults are off.** Version addresses (`preview_urls`) would let an old version answer with the real database. Request logs (`invocation_logs`) would keep the address of each button press, which holds a signature.

### Checking health

7. **`GET /health` answers `{"status": ..., "commit": ...}` to anyone.** It is `ok` only if the settings are valid, the real database opened, and the object that holds it runs the same version. It must also be opened at the host in `PUBLIC_BASE_URL`, because the phone's buttons go there. It names the commit even when a secret is missing. It never shows a setting's name or value; the Worker's log names the setting.
8. **A GitHub workflow asks from outside** (`.github/workflows/health.yml`). After each merge it waits up to 15 minutes for that exact commit to answer. It also needs `ok` and every database attack refused. Anything else fails, including no answer and a gate address that was never set.
9. **A failure opens a GitHub issue assigned to the owner.** GitHub's phone app can send a push for an assigned issue. Failed runs are not on its list of push events ([notification settings](https://docs.github.com/en/subscriptions-and-notifications/get-started/configuring-notifications) [GH]).
10. **The first check fails on purpose.** Cloudflare deploys before the secrets exist, so the first answer is `not configured`. The setup steps use this to prove that the alert reaches the phone.

The workflow needs only the gate's address, which is not a secret. It holds no credential and no Cloudflare key.

### Attacking the live database

11. **`GET /attack-check` runs 16 fixed attacks and shows the result.** They include changing the log, spending twice, and turning a denial into an approval. The owner opens the address in a phone's browser. The health workflow reads it too.

| Question | Answer |
|---|---|
| Who can start it? | Anyone. It takes no credential, because it gives nothing away and takes no input |
| What can a caller choose? | Nothing. The attacks are written in `src/attack-check.ts`. The Worker sends the object a request of its own, which holds only the version, never the caller's |
| What can it touch? | Only its own storage. `AttackCheck` is a separate class, and each Durable Object can open only its own database. The object's name comes from the commit and the date |
| Can it reach the real gate? | It is given no way to. The class `Gate`, which holds the real data, contains no attack code |
| What does it cost? | One Worker request and one object request each time, the same as a refused caller (ADR 0007). The attacks run once a day for each version. That run reads about 560 rows, writes about 60, and stores about 50 KB (measured). Later calls read 4 rows |

12. **An attack counts as refused only if the expected rule stopped it and the stored rows are unchanged.** So a spelling mistake in an attack cannot pass as a refusal. Tests remove each protection in turn and check that the result says so.
13. **A result is shown only for the version that produced it.** After a deploy, an object that is in use can run the old code for up to five minutes ([code updates](https://developers.cloudflare.com/durable-objects/deployments/durable-objects-code-updates/) [CF]). So the Worker names its commit, and the object refuses to run, save, or show anything if its own code has another one. It answers `updating`, and the health check asks again. A version with no commit gets no result. A test starts the old version in the new version's object and then restarts it.
14. **It never deletes anything.** Each day and version gets a new, empty object. At one version a day that is about 18 MB a year, of 5 GB allowed ([pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/) [CF]).
15. **It works before any secret exists**, so the database can be checked before anyone trusts the gate.

Health and attack answers are not logged as refusals, because nothing was refused. Asking for them writes nothing to the real database.

### Names that Cloudflare lets through

Every request to a `workers.dev` address passes Browser Integrity Check, which cannot be turned off there. It blocks some programs that send only their library's name, with error 1010, before the Worker runs. Cloudflare recommends a descriptive `User-Agent` ([workers.dev](https://developers.cloudflare.com/workers/configuration/routing/workers-dev/) [CF]). The remote executor and the health check now send one. ntfy's Android app sends its own, `ntfy/<version> ...` ([source](https://github.com/binwiederhier/ntfy-android/blob/main/app/src/main/java/io/heckel/ntfy/util/HttpUtil.kt), read 2026-12-26). We found none set in the [button code](https://github.com/binwiederhier/ntfy-ios/blob/main/ntfy/Utils/ActionExecutor.swift) of ntfy's iPhone app (read 2026-12-26), and we do not know what Claude's connector sends. All of these need a real test in task 2.6.

## Going back to the previous version

`docs/SETUP.md` has the steps. What to know:

- **A rollback changes the code, not the data.** So a new migration must also work with the version before it. Adding tables or indexes is safe. Removing or renaming something is not.
- **It also brings back that version's settings and secrets**, because a version includes them ([versions](https://developers.cloudflare.com/workers/versions-and-deployments/) [CF]). After replacing a leaked secret, never roll back to a version from before the change.
- **It does not change `main`.** The next merge deploys `main` again, so undo the bad change there first.
- **Cloudflare refuses a rollback past a change to the classes themselves** ([rollbacks](https://developers.cloudflare.com/workers/versions-and-deployments/rollbacks/) [CF]). That is why `AttackCheck` is there from the first deploy.
- Only the 100 newest versions can be used (same page).

## Known limitation: direct access to the database

The database rules stop mistakes and bugs in the gate's own code. They do not stop someone who can run any SQL on the real database, which means the owner's Cloudflare account or a new version of the code. Such a person can:

- overwrite an audit event, or make a used approval look unused, with `INSERT OR REPLACE`. SQLite does this without running the triggers that refuse updates and deletes
- mark a waiting request as approved

No address of the gate runs SQL from a caller, so an agent or a stranger cannot do this. The owner chose not to fix the audit log part for now, as minor. The attack check tests neither, and its answer says so under `not_checked`.

## Consequences

- **Merging this task opens one alert**, because the gate's address is not set yet.
- **The tests run on the build machine that holds Cloudflare's deploy key.** A merged change, or a package it installs, could misuse that key. This adds to ADR 0005's condition that nothing unreviewed is merged.
- **A health run waits for Cloudflare's build**, and that waiting uses GitHub's included minutes.
- **Task 3.1 must not merge with GitHub's built-in `GITHUB_TOKEN`**, or it must start the health workflow itself. A push made with that token starts no workflow ([GITHUB_TOKEN](https://docs.github.com/en/actions/concepts/security/github_token) [GH]).
- If a stranger uses up the day's free requests, the health check fails too. That is correct: the gate has stopped.

## Alternatives considered

- **A credential for the attack check.** Rejected: a phone's browser cannot send a header. A credential in the address ends up in logs (ADR 0006), and a page to type it into is more to attack. There is nothing for it to protect.
- **Saving the commit beside each result, and running again if it differs.** Rejected: the second run would meet the first one's rows and the limit of 5 requests an hour. Refusing first leaves the object empty.
- **An attack mode inside `Gate`, on an object with another name.** Rejected: the class with the real data would contain the attacks, and one wrong name would aim them at it.
- **Typing the attacks into Cloudflare's Data Studio.** Rejected: one wrong object name attacks the real log.
- **A second, separate Worker for the attacks.** Rejected: it would test another deployment, not this one, and would need its own setup.
- **An MCP tool that starts the check.** Rejected: the owner would be trusting the agent's account of the result.
- **Checking health at the end of the deploy command.** Rejected: it cannot report a build that never started, and the result stays in Cloudflare's build log.
- **Sending failures through ntfy.** Rejected: only the Worker knows the topic, and a broken Worker cannot send.
- **Cloudflare's own version id.** Rejected: its [binding](https://developers.cloudflare.com/workers/runtime-apis/bindings/version-metadata/) is marked beta [CF], and the id changes whenever a secret does, so it cannot be compared with `main`.
- **Cloudflare Access in front of the address.** Rejected for these pages: it adds a sign-in that the health check would then need a credential for.
