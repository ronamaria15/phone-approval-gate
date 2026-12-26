# Setting up the gate from your phone

These are the owner's steps for tasks 2.5a and 2.6. You need a browser, the ntfy app, and a password manager. No computer is needed. Do the parts in order.

**Never paste a secret into a chat, a GitHub comment, or this repository.** Copy it from your password manager straight into the field that needs it. Claude never needs to see one.

Nobody has done these steps on a phone yet. Menu names come from the vendors' documentation, read on 2026-12-26. Steps marked **(?)** are ones we could not confirm; [the last section](#what-we-could-not-confirm) lists them. If a screen looks different, stop and ask. If a page is hard to use, try your browser's "Desktop site" option.

## Part 1: Make the secrets

In your password manager, use the generator to make **four different** passwords. For each, choose:

- Length: **40**
- Capital letters, small letters, and digits: **on**
- Symbols and spaces: **off**

Save them under these names:

| Name | What it is for |
|---|---|
| `WEBHOOK_SECRET` | Signs the Approve and Deny buttons. Whoever has it can approve |
| `REQUEST_CREDENTIAL` | Lets Claude ask and check |
| `SPEND_CREDENTIAL` | Lets the merge workflow use an approval. Never give it to Claude |
| `NTFY_TOPIC` | The private name of your notification channel. Whoever has it can read your messages and approve |

Do not make up a password yourself, and do not use a shorter one. The gate refuses everything if a secret is under 32 characters or used twice.

## Part 2: Subscribe your phone

1. Install the **ntfy** app and allow notifications.
2. Add a subscription. Paste your `NTFY_TOPIC` as the topic name, and leave the server as `ntfy.sh`. Do not use a name the app suggests.

The topic must be new. Do not reuse one from earlier alerts.

## Part 3: Connect Cloudflare to GitHub

1. In [Cloudflare's dashboard](https://dash.cloudflare.com), open **Profile > Authentication** and turn on two-factor sign-in. Save the backup codes in your password manager.
2. Go to **Workers & Pages > Create application > GitHub**.
3. GitHub asks what Cloudflare may see. Choose **Only select repositories**, then `phone-agent-gate`.
4. Select the repository and fill in the form:

   | Field | Value |
   |---|---|
   | Project or Worker name | `phone-agent-gate` (exactly this) |
   | Production branch | `main` |
   | Build command | leave empty |
   | Deploy command | `npm run deploy` |
   | Builds for other branches, or preview builds | **off** |
   | Root directory | leave as it is |
   | API token | let Cloudflare create it. Do not copy it anywhere |
   | Build variables | none |

5. Select **Save and Deploy**, and wait for the build to finish.
6. Open the Worker, then **Settings > Build > Branch control**. Check that **Enable Preview Builds** is off. This matters: otherwise code nobody reviewed runs next to the deploy key.
7. Copy the Worker's address from **Settings > Domains & Routes**. It looks like `https://phone-agent-gate.<your name>.workers.dev`.

If the build fails, open its log under **Deployments > View build history**. If a test failed, nothing was deployed. Tell Claude what the log says.

The gate is now running, but it refuses everything because it has no secrets.

## Part 4: Check that a failure reaches you

1. In a browser, open the repository on GitHub, then **Settings > Secrets and variables > Actions > Variables**. Select **New repository variable**:

   | Field | Value |
   |---|---|
   | Name | `GATE_URL` |
   | Value | the address from Part 3, with nothing after `workers.dev` |

2. In the GitHub app, open **Profile > settings > Notifications** and turn on the push for being assigned.
3. In the repository, open **Actions > Health > Run workflow**, choose `main`, and run it.
4. **It should fail**, because the secrets are missing. Within a few minutes GitHub should open an issue assigned to you, called "The gate failed its health check".

If the issue exists but your phone stayed quiet, fix the notification settings now. This is how you will hear about a bad deploy. Merging task 2.5 already opened one such issue, which you can close.

## Part 5: Add the secrets

In Cloudflare, open the Worker, then **Settings > Variables and Secrets > Add**. Add all five, then select **Deploy**:

| Type | Name | Value |
|---|---|---|
| Secret | `WEBHOOK_SECRET` | from your password manager |
| Secret | `REQUEST_CREDENTIAL` | from your password manager |
| Secret | `SPEND_CREDENTIAL` | from your password manager |
| Secret | `NTFY_TOPIC` | from your password manager |
| Text | `PUBLIC_BASE_URL` | the address from Part 3, with nothing after `workers.dev` |

For the first four, check that the type is **Secret** before you save. A **Text** value stays readable. Do not add `GATE_COMMIT`; each deploy sets it.

## Part 6: Check the gate

1. Run **Actions > Health** again. It should now pass. Close the issue it opened before.
2. Open `<your address>/health` in your browser. It should show `"status": "ok"`. The `commit` should match the newest commit on `main`.
3. Open `<your address>/attack-check`. It should say `every attack was refused`. This tried 16 attacks on a separate test database, never on your real one. `not_checked` names a known gap.

**Do not go on unless all three are right.** You can open both pages at any time.

Then give Cloudflare's key fewer rights, if you can **(?)**. In **My Profile > API Tokens**, edit the token that Cloudflare made for builds. Remove Workers KV Storage, Workers R2 Storage, and Workers Routes. Then open the last build and select **Retry build**. If it fails with a permission error, put them back.

## Part 7: Connect Claude

1. Open [claude.ai/customize/connectors](https://claude.ai/customize/connectors) and choose **Add > Add custom connector**.
2. Enter `<your address>/mcp` as the server address, and name it `Phone gate`.
3. The form has more than one version. Use what yours shows:

   | If you see | Do this |
   |---|---|
   | **API key** | Choose it, paste `REQUEST_CREDENTIAL`, and under **Send as** choose **Authorization: Bearer** |
   | **Request headers** (perhaps under **Advanced**) | Choose **No sign-in**, pick the header `authorization`, and enter the word `Bearer`, a space, and then `REQUEST_CREDENTIAL` |

4. Select **Add**.

Check twice that you did not paste `SPEND_CREDENTIAL`.

## Part 8: Try it (task 2.6)

Start a new Claude chat with the connector turned on. Nothing runs in these tests. They only ask, and wait for your answer.

1. **Approve.** Send Claude:

   > Use Phone gate to request approval. Type `run_command`, target `phone test`, params `{"command": "echo", "args": ["hello"]}`, summary `First test`, valid for 10 minutes. Tell me the request id, then wait for me.

   Your phone should show `echo hello` on the first line, then the type and target, then "Agent says". Open the message in full and press **Approve**. Then ask Claude to check it. It should say `approved`.

2. **Deny.** Send the same message with the summary `Second test`. Press **Deny**. The check should say `denied`.
3. **Let one expire.** Send it again, valid for 1 minute. Wait 2 minutes, then press **Approve** anyway. The button should fail, and the check should say `expired`.

The gate accepts at most 5 new requests an hour.

If all three work, tick 2.5a and 2.6 in `docs/TASKS.md` on `main`. Claude sessions can now ask for approval through this connector. Until task 3.1 is done, an approval does not merge anything by itself.

## If the health check fails

The failed run shows one line with the reason. While you find out why, nothing unsafe happens: the gate either refuses, or the older version is still running.

| The message says | What to do |
|---|---|
| `GATE_URL must be an address` | Set the variable, as in Part 4 |
| `did not answer` | Check the address, and that it is on in **Settings > Domains & Routes**. If the gate worked earlier today, the free daily limit may be used up. It starts again at 00:00 UTC |
| `the new version is not answering` | The deploy failed, or you went back to an older version. Look under **Deployments > View build history** |
| `a setting is missing or wrong` | Open the Worker's logs, then open `/health` again. The log names the setting. Fix it as in Part 5 |
| `the gate's database did not open` | Go back to the previous version, then tell Claude. Your data is still there |
| `updating` | Run the check again |
| `unexpected answer, with status 403` | Cloudflare may be blocking the check. Tell Claude |
| `do not trust this gate` | Stop the gate, as below, and tell Claude which attacks it lists |

If a button on your phone fails or Claude cannot connect, but `/health` says `ok`, Cloudflare may be blocking that app with error 1010. Tell Claude. The way out is a web address of your own instead of `workers.dev`.

## Going back to the previous version

1. In Cloudflare, open the Worker, then **Deployments**.
2. Next to the version you want, open the three-dot menu and select **Rollback**.
3. Open `<your address>/health`. It should say `ok` with the older commit.
4. **Ask Claude to undo the bad change on `main` before you merge anything else.** The next merge deploys `main` again.

Your requests and audit log stay as they are. The Health workflow fails until `main` is deployed again, because it expects the newest version.

Do not go back to a version from before you replaced a leaked secret, because the old secret comes back with it. A version from before Part 5 has no secrets, so it refuses everything.

## Stopping the gate at once

1. **Settings > Builds > Disconnect**, so that no merge turns it back on.
2. **Settings > Variables and Secrets**: delete `WEBHOOK_SECRET`, then select **Deploy**. The gate now refuses everything.
3. **Settings > Domains & Routes**: turn off `workers.dev`.

This deletes no data. Before you start it again after a leak, make new secrets.

## What we could not confirm

- The field names and order in Cloudflare's **Create application** form, how its pages work on a phone, and whether the form lets you turn preview builds off before the first build.
- Whether the smaller key in Part 6 is enough.
- That the tests pass on Cloudflare's build machine. They pass on ours.
- That the live database refuses the attacks. Part 6 finds out.
- That GitHub's phone app sends a push for an issue opened by a workflow. Part 4 finds out.
- That Cloudflare lets through ntfy's buttons and Claude's connector. Part 8 finds out.
- Which connector form Claude shows you.
