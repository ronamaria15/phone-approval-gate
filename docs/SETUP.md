# Setting up the gate from your phone

These are the owner's steps for tasks 2.5a, 2.5d, and 2.6. You need a browser, the ntfy app, and a password manager. They are meant to work without a computer, but nobody has tried them on a phone yet. Do the parts in order.

**Never paste a secret into a chat, a GitHub comment, or this repository.** Copy it from your password manager straight into the field that needs it. Claude never needs to see one.

Menu names come from the vendors' documentation, read on 2026-12-26. Steps marked **(?)** are ones that documentation did not confirm; [the last section](#what-we-could-not-confirm) lists them. If a screen looks different, stop and ask. If a page is hard to use, try your browser's "Desktop site" option.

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
4. Select the repository and fill in the form **(?)**. The settings exist, but their names and order here may differ. If preview builds cannot be turned off here, step 6 does it:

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
7. Copy the Worker's address from **Settings > Domains & Routes** **(?)**. It looks like `https://phone-agent-gate.<your name>.workers.dev`.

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
4. **It should fail**, because the secrets are missing. Within a few minutes GitHub should open an issue assigned to you, called "The gate failed its health check", and your phone should show a push **(?)**.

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
2. Open `<your address>/health` in your browser. It should show `"status": "ok"`. The `commit` should match the newest commit on `main`. If it says `not at its own address`, `PUBLIC_BASE_URL` is wrong: correct it as in Part 5.
3. Open `<your address>/attack-check`. It should say `every attack was refused`. This tried 22 attacks on a separate test database, never on your real one. `not_checked` names a known gap.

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

**Task 2.6 now waits for Chrome. Skip this part and go to [Part 9](#part-9-set-up-this-phone-task-25d).** ntfy refused the alerts from Cloudflare, so the gate will move to alerts through Chrome (ADR 0009). The steps below are for ntfy. Task 2.5e will rewrite them, so do not tick 2.6 for them.

Start a new Claude chat with the connector turned on. Nothing runs in these tests. They only ask, and wait for your answer.

1. **Approve.** Send Claude:

   > Use Phone gate to request approval. Type `run_command`, target `phone test`, params `{"command": "echo", "args": ["hello"]}`, summary `First test`, valid for 10 minutes. Tell me the request id, then wait for me.

   Your phone should show `echo hello` on the first line, then the type and target, then "Agent says". Open the message in full and press **Approve**. Then ask Claude to check it. It should say `approved`.

2. **Deny.** Send the same message with the summary `Second test`. Press **Deny**. The check should say `denied`.
3. **Let one expire.** Send it again, valid for 1 minute. Wait 2 minutes, then press **Approve** anyway. The button should fail, and the check should say `expired`.

The gate accepts at most 5 new requests an hour.

To tick a task or write a result in `docs/TASKS.md`, the simplest way is to ask Claude for a pull request. To do it yourself on GitHub's website:

1. Look at **Settings > Emails** in your GitHub account. If **Keep my email addresses private** is on, GitHub writes the commit with a hidden address and does not let you choose another. The `commit-email` check then fails, so use the pull request instead.
2. Edit the file on `main`. If GitHub shows a list of email addresses before you commit, choose the one that your earlier commits in this repository use. Do not choose one that ends in `users.noreply.github.com`.

Either way, the change to `main` starts another deploy and another Health run. That is normal, and the run should pass.

Claude sessions can now ask for approval through this connector. Until task 3.1 is done, an approval does not merge anything by itself.

## Part 9: Set up this phone (task 2.5d)

This tells the gate which Chrome is yours, and sends that Chrome one test alert. **Requests still reach you through ntfy.** Task 2.5e will let you switch.

You need `OWNER_CREDENTIAL`. If it is not in Cloudflare yet:

1. In your password manager, generate one more password, with the same choices as in Part 1. It must be different from the others. Save it as `OWNER_CREDENTIAL`. **Never give it to Claude, and never type it in a chat.** Whoever has it can put their own phone in place of yours.
2. In Cloudflare, open the Worker, then **Settings > Variables and Secrets > Add**. Choose the type **Secret**, enter the name, paste the value, and select **Deploy**.
3. Open `<your address>/health`. It should still say `ok`. If it says `not configured`, the secret is too short, has a space, or is the same as another one.

### Put the page on your Home screen

Do this once. Chrome can take away the notification permission from sites you rarely use, but [not from installed web apps](https://blog.google/chromium/automatic-notification-permission/) (checked 2026-12-26).

1. Open **Chrome** on your phone, not in an Incognito tab.
2. **Type** the address yourself: `https://`, the rest of your address from Part 3, and `/setup`. If it says `not found`, the secret is not saved yet, or the new version is not deployed yet.
3. Tap Chrome's **More** menu (three dots), then **Add to Home screen**, then **Install** **(?)**.
4. Check that **Phone gate** is now among your apps, with a white lock on blue.

**From now on, open this page only with that icon, or with a bookmark you made yourself. Never from a link, not even one from Claude.** If a message says "alerts failed, set up again here", do not tap it. A copy of the page could steal the secret, and then someone else could approve for you.

### Set it up

1. Tap the **Phone gate** icon.
2. Paste `OWNER_CREDENTIAL` into the field. If Chrome offers to save the password, say no.
3. Tap **Set up this phone**. If Chrome asks about notifications, tap **Allow**.
4. Wait for **This phone is set up**. An alert called **A phone was set up for your gate** should show on the phone. The page then says **The test alert arrived on this phone**.
5. Read the list at the bottom, newest first. The top one should say **ACTIVE**, with the time of just now.

If the page says **It replaced the setup of** some time, that earlier setup no longer works. That is right if you made it. **If the list has a setup you did not make, or if the alert "A phone was set up for your gate" ever comes when you did nothing, someone else has your secret.** Go to [If OWNER_CREDENTIAL leaks](#if-owner_credential-leaks) at once.

To look at the list later, open the page, paste the secret, and tap **Only show the setups**. That changes nothing.

Set the phone up again when you get a new phone, clear Chrome's data, or change `OWNER_CREDENTIAL` or `WEBHOOK_SECRET`. Only the newest setup works.

### If something else shows

| What you see | What to do |
|---|---|
| `accepted the test alert`, but nothing arrived after a minute | Google took it, but the phone did not show it. Check that Android allows notifications for Chrome and for **Phone gate** **(?)**, then set it up again. If it repeats, tell Claude |
| `refused the test alert`, with a status | Google said no. Set it up again. If it repeats, tell Claude the number |
| `No answer from fcm.googleapis.com` | Google did not answer the gate in time. The alert may still arrive. If not, set it up again |
| `Chrome could not register this phone with Google` | Your phone cannot reach Google, perhaps because of the Wi-Fi or a VPN. Try mobile data. Until a setup succeeds, this phone may get no alerts through Chrome |
| `The gate did not answer within 30 seconds` | Check the connection. Then tap **Only show the setups**, to see whether the setup was saved |
| `the gate does not send to this push host` | Chrome uses a host that the gate does not know, so nothing was saved. Tell Claude the name after **Push host** |
| `Notifications are not allowed for this page` | Nothing was saved. Hold your finger on the **Phone gate** icon, then tap **App info**, then **Notifications**, and allow them **(?)**. If that does not help, or you see no such choice, open the page in Chrome itself, with a bookmark you made yourself. There, tap Chrome's **More** menu, then **Site controls** (**Page info** in some versions), then **Permissions**, and allow **Notifications** **(?)** ([Chrome Help](https://support.google.com/chrome/answer/3220216?co=GENIE.Platform%3DAndroid), checked 2026-12-26 through a search summary only). Then try again |
| `The secret is empty, or has a character that no secret has` | Nothing was sent. Copy the secret from your password manager again |
| `missing or wrong credential` | Paste the secret again |
| `too many refused requests` | The secret is wrong, and too many wrong ones were tried today. The right one still works |
| `not found (status 404)`, although the page opens | Part of the gate still runs with the settings from before you added the secret. Wait five minutes and try again |
| `unknown decision (status 400)` | Part of the gate still runs the version from before this page. Nothing was saved. This can last five minutes after a deploy. Wait until `<your address>/health` says `ok`, then try again |

Never include the secret when you tell Claude what you saw.

## If OWNER_CREDENTIAL leaks

Do this if someone else may have seen the secret, or if there is a setup you did not make. All of it works from a phone.

1. **Stop the gate**, as in [Stopping the gate at once](#stopping-the-gate-at-once). Nothing can be approved or run while it is stopped.
2. In your password manager, make a new `OWNER_CREDENTIAL` **and** a new `WEBHOOK_SECRET`, as in Part 1. In Cloudflare, replace the old `OWNER_CREDENTIAL` now. Do not add `WEBHOOK_SECRET` yet, because that starts the gate.
3. **Wait 24 hours.** An approval that the thief already gave cannot be taken back, and can last that long.
4. Start the gate again: add the new `WEBHOOK_SECRET`, turn `workers.dev` back on, and connect the build again as in Part 3. Check that preview builds are still off. Then do Part 6, steps 1 to 3.
5. Open the page **with your own icon**, and set up this phone again. The old setups stay in the list, but only yours, at the top, should say **ACTIVE**.
6. **Never go back to a version from before the change.** The old secrets come back with it.

If you may have typed the secret on a copy of the page, also delete the link or message that took you there.

## If the health check fails

The failed run shows one line with the reason. While you find out why, nothing unsafe happens: the gate either refuses, or the older version is still running.

| The message says | What to do |
|---|---|
| `GATE_URL must be an address` | Set the variable, as in Part 4 |
| `GATE_URL and the gate's PUBLIC_BASE_URL are different addresses` | Compare both with the address in **Settings > Domains & Routes**. Correct the wrong one: `GATE_URL` as in Part 4, `PUBLIC_BASE_URL` as in Part 5. Then run the check again |
| `did not answer` | Nothing came back in time, or the address sent the check somewhere else. Run the check again. If it repeats, compare `GATE_URL` with the address in **Settings > Domains & Routes**, and look at [Cloudflare's status page](https://www.cloudflarestatus.com) |
| `unexpected answer, with status 404` | Cloudflare found no gate at this address. Compare `GATE_URL` with **Settings > Domains & Routes**, and check that `workers.dev` is on there. Just after a deploy, wait two minutes and run the check again |
| `unexpected answer, with status 429` | The free daily limit is probably used up **(?)**. Going back to an older version does not help. Run the check again after 00:00 UTC, when the limit starts again. If it still fails, tell Claude |
| `unexpected answer, with status 403` | Cloudflare is blocking the check before it reaches the gate. Tell Claude |
| `unexpected answer`, with any other status | Run the check again. If it repeats and began with a merge, go back to the previous version. Tell Claude the status, and what the address shows in your browser |
| `the new version is not answering` | The deploy failed, or you went back to an older version. Look under **Deployments > View build history** |
| `a setting is missing or wrong` | Open the Worker's logs (select the Worker, then **Observability**), then open `/health` again. A line can take a minute to appear. The log names the setting. Fix it as in Part 5 |
| `the gate's database is not working` | Open the Worker's logs, then open `/health` again, and read the line that starts `the gate's object did not answer`. If it mentions a limit, a free daily limit is probably used up **(?)**: going back does not help, so run the check again after 00:00 UTC. If not, and this began with a merge, go back to the previous version. Tell Claude what the line says. Your data is still there |
| `the gate says "updating"`, `the attack check says "updating"`, or `the attack check is answering for another version` | Part of the gate still runs the older version. This can last five minutes after a deploy. Wait, then run the check again. If it repeats, tell Claude |
| `the attack check says "the attack check did not run"` | The attacks could not be tried, so nothing is known about them. Open the Worker's logs, then open `/attack-check` again. If the new line mentions a limit, run the check again after 00:00 UTC **(?)**. If not, tell Claude what it says. Do not rely on this version until the check passes |
| `do not trust this gate` | Stop the gate, as below, and tell Claude which attacks it lists |

If the run shows none of these lines, the check itself did not finish. Run it again, and tell Claude if it repeats.

If no notification arrives, ask Claude for the whole `notification_error` the gate gave. `ntfy answered 429` means one of [ntfy's limits](https://docs.ntfy.sh/publish/#limitations) is reached (checked 2026-12-26). The free plan counts messages by sender address, and Cloudflare's addresses may be shared with others, who could use up the limit **(?)**. Try again an hour later. If it keeps happening, tell Claude.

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

This deletes no data. Before you start it again after a leak, make new secrets. For `OWNER_CREDENTIAL`, follow [its own steps](#if-owner_credential-leaks).

## What we could not confirm

- That all of this can be done on a phone. Nobody has tried.
- The field names and order in Cloudflare's **Create application** form, and whether it lets you turn preview builds off before the first build.
- That **Settings > Domains & Routes** shows the address in a form you can copy.
- That Cloudflare answers with status 429 when the daily request limit is used up. It documents error 1027 for this, but not the status.
- What the log says when the database reaches a daily limit. Cloudflare says only that calls may fail with an error, and that the limits start again at 00:00 UTC.
- Whether the smaller key in Part 6 is enough.
- That the tests pass on Cloudflare's build machine. They pass on ours.
- That the live database refuses the attacks. Part 6 finds out.
- That GitHub's phone app sends a push for an issue opened by a workflow. Part 4 finds out.
- That Cloudflare lets through ntfy's buttons and Claude's connector.
- That alerts through Chrome arrive on mobile data or with battery saver on. One test alert arrived on the owner's phone on 2026-12-26, but these two were not tried.
- The names in Chrome's menu for installing the page ([Chrome's developer blog](https://developer.chrome.com/blog/how_chrome_helps_users_install_the_apps_they_value) says **More > Add to Home screen > Install app**, checked 2026-12-26 through a search summary only), and for allowing a page's notifications again. Also, whether the installed page has that menu. We found no official page that says so, or that names the way through the icon (searched 2026-12-26).
- The names of Android's notification settings. They differ between phones.
- Which connector form Claude shows you.
