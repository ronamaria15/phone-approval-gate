# Setting up the gate from your phone

These are the owner's steps for tasks 2.5a, 2.5d, 2.6, and 3.2. You need an Android phone with Chrome, and a password manager. They work without a computer: the owner did them on a phone. [The last section](#what-we-could-not-confirm) lists what is still open.

**This is not your repository?** Make your own copy first, as [the README](../README.md#set-up-your-own-gate) says. One gate serves one person and one phone.

- **Your gate already runs, with ntfy?** Go to [If you already set up the gate with ntfy](#if-you-already-set-up-the-gate-with-ntfy). You do not need to repeat Parts 1 to 6.
- **Your gate works with Chrome, and you want it to merge?** Go to [Part 9](#part-9-let-the-gate-merge-task-32).
- **Starting from nothing?** Do Parts 1 to 8 in order. Part 9 is optional.

How it works: Claude asks. The gate sends an alert to Chrome on your phone, which says only that something is waiting. You tap it, and a page of the gate shows the whole request with **Approve** and **Deny**. Nothing runs unless you press **Approve** there.

**Never paste a secret into a chat, a GitHub comment, or this repository.** Copy it from your password manager straight into the field that needs it. Claude never needs to see one.

Menu names come from the vendors' documentation, read on 2026-12-26. Steps marked **(?)** are ones that documentation did not confirm; [the last section](#what-we-could-not-confirm) lists them. If a screen looks different, stop and ask. If a page is hard to use, try your browser's "Desktop site" option.

## If you already set up the gate with ntfy

Nothing changed for you yet. Requests go to ntfy until you choose Chrome here. Your secrets, your Claude connector, and your phone setup all stay as they are.

1. **Check that the new version runs.** Open `<your address>/health`. It should say `ok`, with the newest commit on `main`.
2. **Close Phone gate fully, then tap your own Phone gate icon.** Do this even if you set up the phone minutes ago: open the list of recent apps and swipe Phone gate away first, because tapping the icon of an open app only shows the old page again. If you set up the phone in a Chrome tab, close that tab, and open the page again with your own bookmark or icon. This gives the phone the new alert script, which can show requests. Wait until the page says **The alert script on this phone is up to date**.
   - If that line is missing, close it fully and open it once more.
   - If it is still missing, or you have neither icon nor bookmark, this Chrome was never set up. Do [Put the page on your Home screen](#put-the-page-on-your-home-screen) and [Set it up](#set-it-up) first, then come back.
   - If it says **Could not check the alert script**, check the connection, close the page fully, and open it again the same way.
3. Paste `OWNER_CREDENTIAL` and tap **Only show the setups**. The top one should say **ACTIVE**. If none does, set up the phone, as in [Set it up](#set-it-up).
4. Do [Choose Chrome](#choose-chrome), then [Part 8](#part-8-try-it-task-26).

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
| `SPEND_CREDENTIAL` | Lets a program on another computer use an approval. Never give it to Claude |
| `OWNER_CREDENTIAL` | Lets you set up your phone. Whoever has it can put their own phone in place of yours, and approve. **Never give it to Claude** |

Do not make up a password yourself, and do not use a shorter one. The gate refuses everything if a secret is under 32 characters or used twice.

## Part 2: Connect Cloudflare to GitHub

1. In [Cloudflare's dashboard](https://dash.cloudflare.com), open **Profile > Authentication** and turn on two-factor sign-in. Save the backup codes in your password manager.
2. Go to **Workers & Pages > Create application > GitHub**.
3. GitHub asks what Cloudflare may see. Choose **Only select repositories**, then `phone-approval-gate`.
4. Select the repository and fill in the form **(?)**. The settings exist, but their names and order here may differ. If preview builds cannot be turned off here, step 6 does it:

   | Field | Value |
   |---|---|
   | Project or Worker name | `phone-agent-gate` (exactly this, although the repository has another name) |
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

**If you ever connect the build again, compare every field above.** Cloudflare can fill in another deploy command. Ours runs the tests first, so a build that ends within a few seconds is a sign of the wrong one, and the health check then says `the new version is not answering`.

If the build fails, open its log under **Deployments > View build history**. If a test failed, nothing was deployed. Tell Claude what the log says.

The gate is now running, but it refuses everything because it has no secrets.

## Part 3: Check that a failure reaches you

1. In a browser, open the repository on GitHub, then **Settings > Secrets and variables > Actions > Variables**. Select **New repository variable**:

   | Field | Value |
   |---|---|
   | Name | `GATE_URL` |
   | Value | the address from Part 2, with nothing after `workers.dev` |

2. In the GitHub app, open **Profile > settings > Notifications** and turn on the push for being assigned.
3. In the repository, open **Actions > Health > Run workflow**, choose `main`, and run it.
4. **It should fail**, because the secrets are missing. Within a few minutes GitHub should open an issue assigned to you, called "The gate failed its health check", and your phone should show a push **(?)**.

If the issue exists but your phone stayed quiet, fix the notification settings now. This is how you will hear about a bad deploy. Merging task 2.5 already opened one such issue, which you can close.

## Part 4: Add the secrets

In Cloudflare, open the Worker, then **Settings > Variables and Secrets > Add** ([Cloudflare's guide](https://developers.cloudflare.com/workers/configuration/environment-variables/), checked 2026-12-26 through a search summary only). Add all six, then select **Deploy**:

| Type | Name | Value |
|---|---|---|
| Secret | `WEBHOOK_SECRET` | from your password manager |
| Secret | `REQUEST_CREDENTIAL` | from your password manager |
| Secret | `SPEND_CREDENTIAL` | from your password manager |
| Secret | `OWNER_CREDENTIAL` | from your password manager |
| Text | `ALERTS` | `chrome` |
| Text | `PUBLIC_BASE_URL` | the address from Part 2, with nothing after `workers.dev` |

For the first four, check that the type is **Secret** before you save. A **Text** value stays readable. Do not add `GATE_COMMIT`; each deploy sets it.

## Part 5: Check the gate

1. Run **Actions > Health** again. It should now pass. Close the issue it opened before.
2. Open `<your address>/health` in your browser. It should show `"status": "ok"`. The `commit` should match the newest commit on `main`. If it says `not at its own address`, `PUBLIC_BASE_URL` is wrong: correct it as in Part 4.
3. Open `<your address>/attack-check`. It should say `every attack was refused`. This tried 22 attacks on a separate test database, never on your real one. `not_checked` names a known gap.

**Do not go on unless all three are right.** You can open both pages at any time.

Then give Cloudflare's key fewer rights, if you can **(?)**. In **My Profile > API Tokens**, edit the token that Cloudflare made for builds. Remove Workers KV Storage, Workers R2 Storage, and Workers Routes. Then open the last build and select **Retry build**. If it fails with a permission error, put them back.

## Part 6: Connect Claude

1. Open [claude.ai/customize/connectors](https://claude.ai/customize/connectors) and choose **Add > Add custom connector**.
2. Enter `<your address>/mcp` as the server address, and name it `Phone gate`.
3. The form has more than one version. Use what yours shows:

   | If you see | Do this |
   |---|---|
   | **API key** | Choose it, paste `REQUEST_CREDENTIAL`, and under **Send as** choose **Authorization: Bearer** |
   | **Request headers** (perhaps under **Advanced**) | Choose **No sign-in**, pick the header `authorization`, and enter the word `Bearer`, a space, and then `REQUEST_CREDENTIAL` |

4. Select **Add**.

Check twice that you did not paste `SPEND_CREDENTIAL`.

## Part 7: Set up this phone, and choose Chrome

The setup tells the gate which Chrome is yours. The setting `ALERTS` tells it to use that Chrome.

You need `OWNER_CREDENTIAL`. If it is not in Cloudflare yet:

1. In your password manager, generate one more password, with the same choices as in Part 1. It must be different from the others. Save it as `OWNER_CREDENTIAL`. **Never give it to Claude, and never type it in a chat.** Whoever has it can put their own phone in place of yours.
2. In Cloudflare, open the Worker, then **Settings > Variables and Secrets > Add**. Choose the type **Secret**, enter the name, paste the value, and select **Deploy**.
3. Open `<your address>/health`. It should still say `ok`. If it says `not configured`, the secret is too short, has a space, or is the same as another one.

### Put the page on your Home screen

Do this once. Chrome can take away the notification permission from sites you rarely use, but [not from installed web apps](https://blog.google/chromium/automatic-notification-permission/) (checked 2026-12-26).

1. Open **Chrome** on your phone, not in an Incognito tab.
2. **Type** the address yourself: `https://`, the rest of your address from Part 2, and `/setup`. If it says `not found`, the secret is not saved yet, or the new version is not deployed yet.
3. Tap Chrome's **More** menu (three dots), then **Add to Home screen**, then **Install** **(?)**.
4. Check that **Phone gate** is now among your apps, with a white lock on blue.

**From now on, open this page only with that icon, or with a bookmark you made yourself. Never from a link, not even one from Claude.** If a message says "alerts failed, set up again here", do not tap it. A copy of the page could steal the secret, and then someone else could approve for you.

### Set it up

1. Tap the **Phone gate** icon.
2. Paste `OWNER_CREDENTIAL` into the field. If Chrome offers to save the password, say no.
3. Tap **Set up this phone**. If Chrome asks about notifications, tap **Allow**.
4. Wait for **This phone is set up**. An alert called **Phone gate: new phone** should show on the phone. Tapping it does nothing, because there is nothing to approve. The page then says **The test alert arrived on this phone**.
5. **If Chrome shows "Possible spam" instead, tap Show notification, then Always allow. Never tap Unsubscribe**, because that stops the alerts. This happened on the first real phone, on 2026-12-27. Chrome judges the words of an alert on the phone itself, and **Always allow** ends that for your gate. If Chrome then offers **Report as not spam**, you do not need it: it sends the alert's content to Google.
6. Read the list at the bottom, newest first. The top one should say **ACTIVE**, with the time of just now.

If the page says **It replaced the setup of** some time, that earlier setup no longer works. That is right if you made it. **If the list has a setup you did not make, or if the alert "Phone gate: new phone" ever comes when you did nothing, someone else has your secret.** Go to [If OWNER_CREDENTIAL leaks](#if-owner_credential-leaks) at once.

To look at the list later, open the page, paste the secret, and tap **Only show the setups**. That changes nothing.

Set the phone up again when you get a new phone, clear Chrome's data, or change `OWNER_CREDENTIAL` or `WEBHOOK_SECRET`. Only the newest setup works.

### Choose Chrome

If you added `ALERTS` in Part 4, do only steps 3 and 4.

1. In Cloudflare, open the Worker, then **Settings > Variables and Secrets > Add**.
2. Choose the type **Text**. The name is `ALERTS`, the value is `chrome`. Select **Deploy**.
3. Open `<your address>/health`. It should say `ok`. If it says `not configured`, the value is not `chrome`, or `OWNER_CREDENTIAL` is missing. The gate refuses everything until you correct it.
4. Tap your **Phone gate** icon, paste the secret, and tap **Only show the setups**. Under **How requests reach you** it should say **Through Chrome**. If it still says **Through ntfy**, check that the name is exactly `ALERTS`, and wait five minutes: part of the gate can still run with the old settings.

From now on, the gate sends nothing to ntfy, and the buttons on old ntfy messages stop working. If an alert through Chrome fails, it does not go to ntfy instead. Claude can tell you, because the gate gives it the reason.

Now do [Part 8](#part-8-try-it-task-26). Keep `NTFY_TOPIC` until that works.

### Go back to ntfy

Only if Chrome does not work for you.

1. Check that `NTFY_TOPIC` is still under **Variables and Secrets**. If not, make a new one: another password as in Part 1, added with the type **Secret**. Then install the **ntfy** app, allow notifications, and add a subscription with that password as the topic name, on the server `ntfy.sh`.
2. Change `ALERTS` to `ntfy`, or delete it, and select **Deploy**.
3. Open `<your address>/health`. It should say `ok`.

The phone setup stays, so you can choose Chrome again at any time. Whoever knows the topic can approve, so if it may have leaked, do not go back without a new one.

### If something else shows

| What you see | What to do |
|---|---|
| `Possible spam. Chrome detected possible spam from` your address | Tap **Show notification**, then **Always allow**. Never **Unsubscribe**. You do not need **Report as not spam**, which sends the alert's content to Google. If you did tap **Unsubscribe**, allow notifications again, as in the row `Notifications are not allowed for this page`, then set up the phone again |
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

## Part 8: Try it (task 2.6)

This is the full test. Nothing runs in it: the requests only ask, and wait for your answer. Start a new Claude chat with the connector turned on.

1. **Approve.** Send Claude:

   > Use Phone gate to request approval. Type `run_command`, target `phone test`, params `{"command": "echo", "args": ["hello from the real command"]}`, summary `This summary says something else`, valid for 10 minutes. Tell me the request id and any notification_error, then wait for me.

   - An alert should come: **Phone gate: a request is waiting**, with the time until which you can answer. It does not say what the request is. If it says **Possible spam**, tap **Show notification**, then **Always allow**.
   - Tap it. A page called **Approve or deny** should open.
   - **Check that the page shows the real command.** The first box should say exactly this:

     ```
     echo "hello from the real command"
     Type: "run_command"
     Target: "phone test"
     ```

     The box below should say `Agent says: "This summary says something else"`. That is only what Claude wrote. Always decide by the first box.
   - Ask Claude to check the request now. It should say `pending`: opening the page decides nothing.
   - Press **Approve**. The buttons are grey for the first second, so that a double tap cannot press one by accident. The top of the page should turn green and say **Recorded: APPROVED**, and the alert should go away. The page then closes after 10 seconds, unless you tap **Keep open**. If Chrome does not let it close, it says **Done. You can close this.**
   - Ask Claude to check it again. It should say `approved`.

2. **Deny.** Send the same message with the summary `Second test`. Tap the alert and press **Deny**. The page should say **Recorded: DENIED**, and the check should say `denied`.
3. **Let one expire.** Send it again, valid for **1 minute**. When the alert comes, tap it but press nothing. Keep the page open. After the minute, the buttons should go away and the page should say **It expired without an answer, so it will not run**. The check should say `expired`.

The gate accepts at most 5 new requests an hour, so two are left for another try.

If all three went right, task 2.6 is done. You can then delete `NTFY_TOPIC` in Cloudflare, and the subscription in the ntfy app, if you had them.

### If the test goes wrong

| What you see | What to do |
|---|---|
| No alert, and Claude reports a `notification_error` | Look it up in the next table |
| No alert, and no error | Google took it, but the phone did not show it. Check that Android allows notifications for Chrome and for **Phone gate** **(?)**. An alert can also come late when the phone saves battery |
| `Possible spam` instead of the alert | Tap **Show notification**, then **Always allow**. Never **Unsubscribe**. [More about this](#if-something-else-shows) |
| **Approve** and **Deny** stay grey | They work after the page has been in front for one second. Tap the text under them |
| The alert **A phone was set up for your gate** (its old name) or **Phone gate: new phone**, just after Claude asked | Either the phone still has the old alert script, which uses the old name, or someone did set up a phone. Close Phone gate fully (swipe it away from the recent apps, or close its Chrome tab), then open it with your own icon or bookmark. Paste the secret, and tap **Only show the setups**. **A setup you did not make means a leak:** go to [If OWNER_CREDENTIAL leaks](#if-owner_credential-leaks). If all are yours, wait for **up to date** on that page, then ask for a new request. If that line is missing, close it fully and open it once more. If it repeats, set up the phone again |
| Tapping the alert opens nothing | Open Chrome and type your address and `/approve`. The page finds the alert by itself. Tell Claude that the tap did not work |
| `There is no alert to show` | The alert was swiped away or already answered. Ask for a new request. The old one expires, and that means no |
| `Several requests are waiting` | Choose one, or tap its alert. The page shows one at a time |
| `The gate did not answer` | Check the connection, then press again. Only one answer can count, so pressing twice does no harm |
| `NOT RECORDED`, with a reason | Your answer did not count. Press again. If it repeats, tell Claude the reason. Without an answer, nothing runs |
| `This press changed nothing: already approved` or `already denied` | An earlier press did count. The page shows which one. **If you never pressed that, someone else did:** go to [If OWNER_CREDENTIAL leaks](#if-owner_credential-leaks) |
| `this phone setup is not active` | The phone was set up again, or a secret changed, after this alert was sent. Ask for a new request. If you did not do that, look at the list of setups |

| `notification_error` | What it means |
|---|---|
| `no phone is set up` | Chrome is chosen, but no setup is active. Set up the phone, as in Part 7 |
| `the push service answered 404`, or `410` | Chrome gave up the registration of this phone. Set it up again |
| `the push service answered` another number | Google refused the alert. Set up the phone again. If it repeats, tell Claude the number |
| `the push service did not answer in time`, or `could not be reached` | The alert may still arrive. If not, ask again later |
| `the gate does not send to this push host` | Set up the phone again. If it repeats, tell Claude |
| One that starts with `ntfy answered` | The gate still uses ntfy. Do [Choose Chrome](#choose-chrome) |

After any of these, Claude must make a **new** request. A retry of the same one sends no second alert.

### When it works

To tick a task or write a result in `docs/TASKS.md`, the simplest way is to ask Claude for a pull request. To do it yourself on GitHub's website:

1. Look at **Settings > Emails** in your GitHub account. If **Keep my email addresses private** is on, GitHub writes the commit with a hidden address and does not let you choose another. The `commit-email` check then fails, so use the pull request instead.
2. Edit the file on `main`. If GitHub shows a list of email addresses before you commit, choose the one that your earlier commits in this repository use. Do not choose one that ends in `users.noreply.github.com`.

Either way, the change to `main` starts another deploy and another Health run. That is normal, and the run should pass.

Claude sessions can now ask for approval through this connector. An approval does not merge anything by itself until you do Part 9.

## Part 9: Let the gate merge (task 3.2)

After this, one tap on **Approve** merges a pull request. The gate does it with its own GitHub App, which you create here. An App is an account for a program, with only the rights you give it.

**On a private repository with GitHub's free plan, this does not stop a merge that goes around the gate.** GitHub enforces rules on `main` only for public repositories and paid plans ([GitHub's documentation](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-rulesets/creating-rulesets-for-a-repository), checked 2026-12-27 in [its source](https://github.com/github/docs)). Anyone with write access, Claude included, can still merge directly. Only Claude's instructions tell it not to. Part 10 changes that.

You need Chrome chosen (Part 7). GitHub's steps below come from the source of its documentation, read on 2026-12-27. Use Chrome, not the GitHub app. If a page is hard to use, turn on **Desktop site** in Chrome's menu.

### Create the App

1. On [github.com](https://github.com), tap your picture, then **Settings > Developer settings > GitHub Apps > New GitHub App** ([GitHub's guide](https://docs.github.com/en/apps/creating-github-apps/registering-a-github-app/registering-a-github-app)).
2. Fill in only this:

   | Field | Value |
   |---|---|
   | GitHub App name | Any free name, at most 34 letters, such as `phone gate` and your initials |
   | Homepage URL | Your GitHub profile's address |
   | Webhook > **Active** | **off** |
   | Where can this GitHub App be installed? | **Only on this account** |

3. Under **Permissions > Repository permissions**, set exactly these three:

   | Permission | Access |
   |---|---|
   | **Checks** | Read-only |
   | **Contents** | **Read and write** |
   | **Pull requests** | Read-only |

   GitHub adds **Metadata: Read-only** by itself **(?)**. Leave everything else on **No access**, above all **Administration** and **Workflows**.
4. Tap **Create GitHub App**. The page then shows a **Client ID**. Copy it into your password manager. It is not secret.

### Install it on chosen repositories

1. On the App's page, tap **Install App**, then **Install** next to your name ([GitHub's guide](https://docs.github.com/en/apps/using-github-apps/installing-your-own-github-app)).
2. Choose **Only select repositories**, and select `phone-approval-gate`, and any other that the gate should merge. **Never All repositories.**
3. Tap **Install**.

### Add the settings that are not secret

In Cloudflare, open the Worker, then **Settings > Variables and Secrets > Add**. Add these four with the type **Text**. Select **Deploy** only after the key below, or merging is off until then, which does no harm.

| Name | Value |
|---|---|
| `GITHUB_APP_ID` | The Client ID |
| `MERGE_REPOS` | `your-name/phone-approval-gate: test, commit-email` |
| `MERGE_NAME` | Your name, as it should be on each merge |
| `MERGE_EMAIL` | The Gmail address that your commits in this repository use |

The email becomes part of every merge commit. Whoever can read a repository can read it there, so everyone can once the repository is public.

In `MERGE_REPOS`, the names after the colon are the checks that must pass. The pull request shows each as `workflow / job (pull_request)`, but the gate needs the job's name alone. So write only the part after the last ` / ` and before ` (pull_request)`, with the same capitals. For example, `Test / test (pull_request)` becomes `test`, and `Commit email / commit-email (pull_request)` becomes `commit-email`. If a job runs a workflow from another file, its own name contains ` / `, as in `build / linux`. Then leave out only the workflow's name at the front **(?)**. Put `;` between repositories:

```
your-name/phone-approval-gate: test, commit-email; your-name/journal: build
```

Each repository needs at least one check that GitHub Actions runs, and its main branch must be called `main`. To add one later, also add it to the App: **Settings > Applications > Installed GitHub Apps > Configure**.

### Add the key

**Whoever has this key can change the code in the chosen repositories. Never send it to Claude, and never put it in a chat, a website that opens files, or a repository.** Do these steps without a break.

1. On the App's page, tap **Credentials > Key pairs > New key** ([GitHub's guide](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/managing-private-keys-for-github-apps)). Older pages call it **Generate a private key**. Chrome downloads a file that ends in `.pem`.
2. Open Android's **Files** app, then **Downloads**. Tap the file and open it with a text viewer **(?)**. If Android offers to install a certificate, cancel. If nothing opens it, rename the file so that it ends in `.txt`, and tap it again **(?)**.
3. Select **all** the text and copy it. It starts with `-----BEGIN RSA PRIVATE KEY-----` and ends with `-----END RSA PRIVATE KEY-----`. Both lines are needed. It does not matter if the lines run together.
4. In Cloudflare, add one more setting: type **Secret**, name `GITHUB_APP_PRIVATE_KEY`, and paste. **Check that the type is Secret.** Then select **Deploy**.
5. Open `<your address>/health`. It should say `"status": "ok"` and `"merging": "on"`. If it says `off, because a setting is missing or wrong`, open the Worker's log (**Observability**), open `/health` again, and read the line that ends in `Refusing every merge`. It names the setting. Everything else in the gate goes on working.
6. **Delete the file:** in the Files app, delete it from **Downloads**, and then from the **Trash** **(?)**. Copy some other text, so that the key is no longer the last thing you copied, and delete it from your keyboard's clipboard list if it has one **(?)**. You need no copy: if the key is ever lost, make a new one.

`merging: on` means that the settings can be read. Only a real request shows whether GitHub accepts them.

### Try it

Ask Claude for three harmless pull requests, such as a corrected word. **Approve also deploys the gate**, because `main` does. Start a new chat, so that Claude sees the new instructions.

1. **Approve.** Say: `Use Phone gate to ask for the merge of pull request #...`. The page shows the number and the repository, then what GitHub says: the title, the number of files, and the checks. Under **Exact details** is the commit. Compare them with the pull request. If you want an explanation first, tap **Ask Claude about this**, and send the question that is filled in. The answer can be wrong, and only the buttons on the page decide. Then press **Approve**. Within half a minute the page should say **Recorded: APPROVED. MERGED into main.** Then look at the pull request on GitHub. It should show as merged, and the merge commit should have your name.
2. **Deny.** Press **Deny** for the second. It stays open.
3. **A newer commit.** Ask for the third, but do not answer. Let Claude push one more commit to it. Then press **Approve**. The page should say **NOT merged: the pull request has another newest commit**.

After the first merge, wait until `/health` shows the new commit. Then let Claude merge `main` into the other two and wait for their checks, because GitHub may not try them again by itself.

### If a merge does not happen

Claude hears the same reasons, some before you are even asked. After any of these, a new request is needed.

| The reason | What to do |
|---|---|
| `merging is not set up, or a setting for it is wrong` | Look at `/health`, as in step 5 above |
| `this repository is not on the gate's list` | Add it to `MERGE_REPOS`, and to the App |
| `the App is not installed on this repository, or its id or key is wrong` | Compare `GITHUB_APP_ID`, look at the App's repositories, or make a new key |
| `the App may lack a permission` | Compare the three permissions. After a change, GitHub asks you to accept it for the installation **(?)** |
| `the check ... did not run on this commit` | Compare the name in `MERGE_REPOS` with the pull request, as [Part 9](#add-the-settings-that-are-not-secret) explains. Or the check has not started yet |
| `main changed in the meantime, or GitHub did not allow this merge` | Ask again. If it repeats, and the pull request changes files in `.github/workflows`, merge it by hand on GitHub: the App may not change those **(?)** |
| `GitHub did not answer`, or `answered with status` | Wait and ask again. If it repeats, tell Claude the number |
| `GitHub has not finished checking for conflicts` | Ask again in a minute |
| `main has moved since GitHub last tried this merge` | Something else was merged first. Tell Claude to merge `main` into the branch, wait for the checks, and ask again |
| **NOT KNOWN whether it was merged** | Look at the pull request, and at the newest commit on `main`, before you ask again |
| **The merge is still running** | Tap **Try again** |

To turn merging off, delete `GITHUB_APP_PRIVATE_KEY` in Cloudflare and select **Deploy**.

## Part 10: Let only the gate change `main` (task 3.3)

Do this after a merge through the gate has worked. The repository must be public, or on GitHub Pro.

**Before you make a repository public,** know that anyone can then see its whole history. GitHub also makes a trial merge for each pull request, with the default email of your account, even if your own commits use another (measured 2026-12-28). Making the repository private again does not take back copies.

1. In the repository, open **Settings > Rules > Rulesets > New ruleset > New branch ruleset**.
2. Fill in:

   | Field | Value |
   |---|---|
   | Name | `Only the gate` |
   | Enforcement status | **Active** |
   | Bypass list | **only** your App, with **Always allow**. Not yourself, and no role |
   | Target branches | **Include default branch** |
   | Restrict updates, Restrict deletions, Block force pushes | on |
   | Restrict creations | on or off, it makes no difference here |
   | Everything else | off |

3. Select **Create**.

From then on, GitHub's own **Merge** button does not work for `main`, for you either. **In an emergency,** for example when the gate is down, set the rule to **Disabled**, merge, and set it to **Active** again.

## If OWNER_CREDENTIAL leaks

Do this if someone else may have seen the secret, or if there is a setup you did not make. All of it works from a phone.

1. **Stop the gate**, as in [Stopping the gate at once](#stopping-the-gate-at-once). Nothing can be approved or run while it is stopped.
2. In your password manager, make a new `OWNER_CREDENTIAL` **and** a new `WEBHOOK_SECRET`, as in Part 1. In Cloudflare, replace the old `OWNER_CREDENTIAL` now. Do not add `WEBHOOK_SECRET` yet, because that starts the gate.
3. **Wait 24 hours.** An approval that the thief already gave cannot be taken back, and can last that long.
4. Start the gate again: add the new `WEBHOOK_SECRET`, turn `workers.dev` back on, and connect the build again as in Part 2. Check that preview builds are still off. Then do Part 5, steps 1 to 3.
5. Open the page **with your own icon**, and set up this phone again. The old setups stay in the list, but only yours, at the top, should say **ACTIVE**. Alerts from before the change no longer work, so swipe them away.
6. **Never go back to a version from before the change.** The old secrets come back with it.

**If another secret leaks:**

| Secret | What to do |
|---|---|
| `WEBHOOK_SECRET` | Whoever has it can approve. Do all the steps above, with a new `WEBHOOK_SECRET`. `OWNER_CREDENTIAL` can stay, but the phone must be set up again |
| `REQUEST_CREDENTIAL` | It can only ask and check. Replace it in Cloudflare and in Claude's connector. Deny any request you do not know |
| `GITHUB_APP_PRIVATE_KEY` | Do [the steps below](#if-the-apps-key-leaks) at once |
| `SPEND_CREDENTIAL` | It can use up an approval, but not give one. Replace it in Cloudflare and wherever the executor has it |
| `NTFY_TOPIC` | It matters only while `ALERTS` is not `chrome`. Then whoever has it can approve. Choose Chrome, or make a new one and subscribe to it |

If you may have typed `OWNER_CREDENTIAL` on a copy of the page, also delete the link or message that took you there.

### If the App's key leaks

Whoever has the key can change the code of every repository that the App is installed on, without asking you.

1. **Block the App now:** on GitHub, **Settings > Applications > Installed GitHub Apps > Configure > Suspend** ([GitHub's guide](https://docs.github.com/en/apps/using-github-apps/reviewing-and-modifying-installed-github-apps)). This matters, because deleting a key may not end the access tokens already made with it, and those last up to an hour.
2. On the App's page, open **Credentials > Key pairs**. Tap **New key**, because GitHub does not let you delete the only one. Then tap **Delete** next to the old one.
3. Look at the newest commits on `main` in **every** repository on the App's list, and at their branches. **If `phone-approval-gate` has a commit you do not know, the gate itself may have been changed, and could have read all its secrets.** Then [stop the gate](#stopping-the-gate-at-once), ask Claude to undo the commit, and replace every secret, as in [If OWNER_CREDENTIAL leaks](#if-owner_credential-leaks).
4. Replace `GITHUB_APP_PRIVATE_KEY` in Cloudflare with the new key, as in [Add the key](#add-the-key), from step 2 on. Then choose **Unsuspend** on the page from step 1.

## If the health check fails

The failed run shows one line with the reason. While you find out why, nothing unsafe happens: the gate either refuses, or the older version is still running.

| The message says | What to do |
|---|---|
| `GATE_URL must be an address` | Set the variable, as in Part 3 |
| `GATE_URL and the gate's PUBLIC_BASE_URL are different addresses` | Compare both with the address in **Settings > Domains & Routes**. Correct the wrong one: `GATE_URL` as in Part 3, `PUBLIC_BASE_URL` as in Part 4. Then run the check again |
| `did not answer` | Nothing came back in time, or the address sent the check somewhere else. Run the check again. If it repeats, compare `GATE_URL` with the address in **Settings > Domains & Routes**, and look at [Cloudflare's status page](https://www.cloudflarestatus.com) |
| `unexpected answer, with status 404` | Cloudflare found no gate at this address. Compare `GATE_URL` with **Settings > Domains & Routes**, and check that `workers.dev` is on there. Just after a deploy, wait two minutes and run the check again |
| `unexpected answer, with status 429` | The free daily limit is probably used up **(?)**. Going back to an older version does not help. Run the check again after 00:00 UTC, when the limit starts again. If it still fails, tell Claude |
| `unexpected answer, with status 403` | Cloudflare is blocking the check before it reaches the gate. Tell Claude |
| `unexpected answer`, with any other status | Run the check again. If it repeats and began with a merge, go back to the previous version. Tell Claude the status, and what the address shows in your browser |
| `the new version is not answering` | The deploy failed, or you went back to an older version. Look under **Deployments > View build history** |
| `a setting is missing or wrong` | Open the Worker's logs (select the Worker, then **Observability**), then open `/health` again. A line can take a minute to appear. The log names the setting. Fix it as in Part 4 |
| `merging is off` | Everything else works, but the gate merges nothing, and that includes a fix for this. Open the Worker's logs, then open `/health` again, and read the line that ends in `Refusing every merge`. It names the setting. Correct it as in [Part 9](#part-9-let-the-gate-merge-task-32). If no setting changed and this began with a merge, go back to the previous version |
| `the gate's database is not working` | Open the Worker's logs, then open `/health` again, and read the line that starts `the gate's object did not answer`. If it mentions a limit, a free daily limit is probably used up **(?)**: going back does not help, so run the check again after 00:00 UTC. If not, and this began with a merge, go back to the previous version. Tell Claude what the line says. Your data is still there |
| `the gate says "updating"`, `the attack check says "updating"`, or `the attack check is answering for another version` | Part of the gate still runs the older version. This can last five minutes after a deploy. Wait, then run the check again. If it repeats, tell Claude |
| `the attack check says "the attack check did not run"` | The attacks could not be tried, so nothing is known about them. Open the Worker's logs, then open `/attack-check` again. If the new line mentions a limit, run the check again after 00:00 UTC **(?)**. If not, tell Claude what it says. Do not rely on this version until the check passes |
| `do not trust this gate` | Stop the gate, as below, and tell Claude which attacks it lists |

If the run shows none of these lines, the check itself did not finish. Run it again, and tell Claude if it repeats.

If no alert arrives, look at [If the test goes wrong](#if-the-test-goes-wrong). With ntfy, `ntfy answered 429` means one of [ntfy's limits](https://docs.ntfy.sh/publish/#limitations) is reached (checked 2026-12-26). Others on Cloudflare can use it up **(?)**, which is why the gate can now use Chrome.

If a button on your phone fails or Claude cannot connect, but `/health` says `ok`, Cloudflare may be blocking that app with error 1010. Tell Claude. The way out is a web address of your own instead of `workers.dev`.

## Going back to the previous version

1. In Cloudflare, open the Worker, then **Deployments**.
2. Next to the version you want, open the three-dot menu and select **Rollback**.
3. Open `<your address>/health`. It should say `ok` with the older commit.
4. **Ask Claude to undo the bad change on `main` before you merge anything else.** The next merge deploys `main` again.

Your requests and audit log stay as they are. The Health workflow fails until `main` is deployed again, because it expects the newest version.

Do not go back to a version from before you replaced a leaked secret, because the old secret comes back with it. The other settings of that time come back too. So a version from before you chose Chrome uses ntfy again, and refuses everything if it finds no `NTFY_TOPIC`. A version from before Part 4 has no secrets, so it refuses everything. One from before Part 9 does not merge: Approve is then only recorded.

## Stopping the gate at once

1. **Settings > Builds > Disconnect**, so that no merge turns it back on.
2. **Settings > Variables and Secrets**: delete `WEBHOOK_SECRET`, then select **Deploy**. The gate now refuses everything.
3. **Settings > Domains & Routes**: turn off `workers.dev`.

This deletes no data. Before you start it again after a leak, make new secrets. For `OWNER_CREDENTIAL`, follow [its own steps](#if-owner_credential-leaks).

## What we could not confirm

The owner did all the parts for Chrome and for merging from an Android phone, by 2026-12-28. These points are still open:

- The field names and order in Cloudflare's **Create application** form, and whether it lets you turn preview builds off before the first build.
- That **Settings > Domains & Routes** shows the address in a form you can copy.
- That Cloudflare answers with status 429 when the daily request limit is used up. It documents error 1027 for this, but not the status.
- What the log says when the database reaches a daily limit. Cloudflare says only that calls may fail with an error, and that the limits start again at 00:00 UTC.
- Whether the smaller key in Part 5 is enough.
- That GitHub's phone app sends a push for an issue opened by a workflow. Part 3 finds out.
- That alerts through Chrome arrive on mobile data or with battery saver on. One test alert arrived on the owner's phone on 2026-12-26, but these two were not tried.
- The names in Chrome's menu for installing the page ([Chrome's developer blog](https://developer.chrome.com/blog/how_chrome_helps_users_install_the_apps_they_value) says **More > Add to Home screen > Install app**, checked 2026-12-26 through a search summary only), and for allowing a page's notifications again. Also, whether the installed page has that menu. We found no official page that says so, or that names the way through the icon (searched 2026-12-26).
- The names of Android's notification settings. They differ between phones.
- Which connector form Claude shows you.
- That GitHub refuses the gate's merge if it changes workflows, and that your email privacy settings on GitHub do not get in the way. Other merges worked with the real GitHub on 2026-12-27 and 2026-12-28, and it marked them as merged by itself.
- How a phone opens, copies, and deletes a `.pem` file. We found no official page for it (searched 2026-12-27).
- How a phone shows GitHub's pages. GitHub's documentation describes a computer.
- Whether deleting a key also ends the access tokens made with it. The steps after a leak assume that it does not.
