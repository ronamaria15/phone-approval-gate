# Setting up the gate from your phone

These are the owner's steps for tasks 2.5a, 2.5c, and 2.6. You need a browser, the ntfy app, and a password manager. They are meant to work without a computer, but nobody has tried them on a phone yet. Do the parts in order.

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

**Task 2.6 now waits for Chrome. Skip this part and go to [Part 9](#part-9-try-one-alert-through-chrome-task-25c).** ntfy refused the alerts from Cloudflare, so the gate may move to alerts through Chrome (ADR 0009). The steps below are for ntfy. Task 2.5e will rewrite them, so do not tick 2.6 for them.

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

## Part 9: Try one alert through Chrome (task 2.5c)

This finds out whether an alert from the gate reaches your phone when the screen is off. The alert is only a test, and there is nothing to approve.

### Add the secret

1. In your password manager, generate one more password, with the same choices as in Part 1: length **40**, letters and digits, no symbols or spaces. Save it as `OWNER_CREDENTIAL`.

   It must be new, and different from the others. **Never give it to Claude, and never type it in a chat.** Later it will be able to approve.
2. In Cloudflare, open the Worker, then **Settings > Variables and Secrets > Add**. Choose the type **Secret**, enter the name `OWNER_CREDENTIAL`, paste the value, and select **Deploy**.
3. Open `<your address>/health`. It should still say `ok`. If it says `not configured`, the secret is too short, has a space, or is the same as another one. The gate refuses everything until you correct or delete it.

### Send the first alert, with the screen off

1. Open **Chrome** on your phone, not in an Incognito tab. **Type** `https://`, the rest of your address, and `/trial` in the address bar yourself. Never open this page from a link, not even one from Claude: a copy of the page could steal the secret. If it says `not found`, the secret is not saved yet, or the new version is not deployed yet.
2. Paste `OWNER_CREDENTIAL` into the field. If Chrome offers to save the password, say no.
3. Tap **Send a test alert**. When Chrome asks, allow notifications.
4. The page shows **Push host** and tells you to turn the screen off. Do it at once, and put the phone down. The 20 seconds start when the gate gets the request, just before the page tells you this, and not at your tap. The gate then sends the alert, even if Chrome closes the page.
5. Wait, and note the time when the phone lights up or makes a sound. It should show **Test alert**.
6. Go back to the page. It says whether the push service accepted the alert, with a status number and the time. The difference between the two times is how long the alert took. If the page is gone, open it as in step 1, paste the secret, and tap **Show the last result**. The gate keeps the result for about 10 minutes.

### Two more tests

Repeat steps 1 to 6 each time. Sending a new alert cancels one that has not arrived yet, so if one is late, wait up to an hour first.

- **On mobile data:** turn Wi-Fi off.
- **With battery saver on:** turn on **Battery saver** in Android's settings **(?)**. Unplug the phone, because charging can turn it off **(?)**.

Turn both back to normal afterwards.

### Write down what happened

For each of the three, tell Claude: did it arrive, how many seconds did it take, which push host did the page show, and what else did the page say? Claude can write it in `docs/TASKS.md` in a pull request. Never include the secret.

| What you see | What it means |
|---|---|
| `accepted the alert`, and it arrived | It works |
| `accepted the alert`, but nothing arrived | Google took it, but the phone did not show it. Check that Android allows notifications for Chrome **(?)**, and try once more. If it still fails, that is the result |
| `refused the alert`, with a status | Google said no. Tell Claude the number |
| `the gate does not send to this push host` | Chrome uses a host that the gate does not know. Tell Claude the name after **Push host** |
| `No answer from fcm.googleapis.com` | Google did not answer within 10 seconds. The alert may still arrive, so wait a few minutes. If nothing comes, send it again. If this repeats, tell Claude |
| `Notifications are not allowed for this page` | Chrome did not get your permission, so nothing was sent. On the page, tap Chrome's **More** menu (three dots), then **Site controls** (**Page info** in some versions), then **Permissions**, and allow **Notifications** **(?)** ([Chrome Help](https://support.google.com/chrome/answer/3220216?co=GENIE.Platform%3DAndroid), checked 2026-12-26 through a search summary only). Then try again |
| `an alert is already on its way` | An alert is still waiting to go out, so the gate did not send a second one. Tap **Show the last result** to follow the first |
| `The gate refused: not found (status 404)`, although the page opens | Part of the gate still runs with the settings from before you added the secret. Wait five minutes and try again |
| `The secret is empty, or has a character that no secret has` | Nothing was sent. Copy the secret from your password manager again. It has only letters and digits |
| `missing or wrong credential` | Paste the secret again |
| `too many refused requests` | The secret is wrong, and too many wrong ones were tried today. The right one still works |
| `The gate has no result` | More than 10 minutes have passed, or the gate restarted. If no alert came, send it again |

If none of the three arrive, stop here. Claude then plans another way (ADR 0009).

If someone else may have seen `OWNER_CREDENTIAL`, make a new one and replace it in Cloudflare.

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

This deletes no data. Before you start it again after a leak, make new secrets.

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
- That an alert through Chrome reaches the phone, and which push host Chrome uses. Part 9 finds out.
- The names in Chrome's menu for allowing a page's notifications again.
- The names of Android's battery saver and notification settings, and whether charging turns battery saver off. They differ between phones.
- Which connector form Claude shows you.
