# 0009: Alert the phone through Chrome, and approve on the gate's own page

- **Status:** Accepted. The trial's alert arrived on 2026-12-26 (task 2.5c). Setting up a phone is built (ADR 0011), and so are real alerts and the page (ADR 0012). The owner still has to try them (task 2.6). ADR 0017 removes ntfy, and with it the choice in points 12 and 13. ADR 0019 replaces the wait of 24 hours after a leak.
- **Date:** 2026-12-26

## Context

In the first live test, the gate saved each request, but ntfy refused every alert whose reason we recorded with `429, code 42908`: the daily message quota was used up. ntfy's free plan counts 250 messages a day by sender address ([limits](https://docs.ntfy.sh/publish/#limitations), and ntfy.sh's own `/v1/tiers`). The gate had sent only a few. Workers most likely share sending addresses with other customers, who used the rest. We cannot fix that from our side.

Also, anyone who learns the ntfy topic name can read the working Approve links.

The owner has an Android phone with Chrome, wants a free solution, and must not have to keep checking a page.

Web facts below were read on 2026-12-26. "Not confirmed" means we found no official source.

## Decision

The gate sends a **web push** to Chrome on the owner's phone. The alert only says that something is waiting. Tapping it opens a page on the gate that shows the whole action, with **Approve** and **Deny**. Google lists [Cloud Messaging, which carries these messages, as no-cost](https://firebase.google.com/pricing).

### Approving

1. **Approve is on the page, not on the alert.** Android may cut off an alert's text, and we found no official figure for how much it shows. A long command could hide its harmful part. The page shows exactly what `describeAction` gives for the stored request, then the agent's summary, labelled as today, and then the buttons. Only a valid signature can fetch that text. This costs one more tap, but a tap on the alert itself approves nothing.
2. **Opening the page decides nothing.** Only pressing a button does, with a POST. The server never hands out an Approve signature to someone who opens the page.
3. **The links never appear in an address.** Chrome's history can be copied to the owner's Google account. The alert carries the signatures, encrypted, and the gate's script on the phone passes them straight to the open page. After a reload, the page gets them from the alert again, or says to open the alert.
4. **The page treats the action as hostile text**, because the agent wrote it. It is shown only as text. The page loads no outside code, cannot be put inside another page, and nothing is kept in a cache.

### Setting up the phone

5. **Only a new secret, `OWNER_CREDENTIAL`, can set up a phone.** The owner enters it once at `/setup`. It is as powerful as approving, must differ from every other secret, and must never reach Claude.
6. **Every signature names the phone setup it was made for**, and works only while that setup is active. So replacing the phone, or changing `OWNER_CREDENTIAL`, also stops links that were already sent. Once Chrome is chosen, old ntfy links stop working too.
7. **One phone at a time, and changes can be seen.** Each setup is a row in a table that is only added to. After the secret is entered, `/setup` lists all setups with their times. The gate also tries to tell a replaced phone, but that message can be lost, so the list is what counts.
8. **The audit log says which setup answered.**

### Sending

9. **The alert is encrypted for that phone** ([RFC 8291](https://www.rfc-editor.org/rfc/rfc8291)). The push service cannot read it, but Google can see when alerts are sent. Chrome itself reads it on the phone.
10. **Alerts are marked urgent and expire with the request**, so none arrives too late to matter.
11. **The gate sends only to allowed push hosts**, over HTTPS and without following redirects, because the phone supplies the address. This holds from the trial on. A host that is not allowed is refused, and the page shows its name, never the full address.
12. **One channel at a time, and no falling back.** Sending to ntfy when Chrome fails would put Approve links on a topic. The gate reports the failure in fixed words, and Claude tells the owner in chat.
13. **Nothing changes until the owner chooses Chrome.** Without the new settings, ntfy works as now, and a missing `OWNER_CREDENTIAL` closes only `/setup`. A secret that is too short or reused, an unknown channel, or Chrome without the secret makes the gate refuse everything, as for the other settings, and `/health` shows it.
14. **The gate makes its own push key** and keeps it in its database, so the owner has none to create. Reading it needs database access, which already allows worse (ADR 0008). The trial uses a throwaway key that its page makes and nobody stores, so it needs no database change. The real setup removes the trial's subscription first, because Chrome ties each one to its key.

## Risks

Most serious first.

| Risk | What limits it | What is left |
|---|---|---|
| **A fake setup page.** Claude, or a message, says "alerts failed, set up again here" and gives a look-alike address | The owner opens `/setup` only from their own Home screen icon or bookmark, **never from a link in a chat**. The guide and the page say so | The owner could still be tricked. Then Claude could approve itself |
| **`OWNER_CREDENTIAL` leaks** | The list of setups shows the thief's; the recovery steps below | Until noticed, a thief can approve |
| **Alerts do not arrive**, because of battery saving or a dead subscription | No answer means no. The trial tests battery saver. Claude can say in chat that it is waiting | The gate may report an alert as sent although it was never shown |
| Google limits Cloudflare's shared addresses, as ntfy did | The trial finds out first | It could start later |
| Chrome removes the permission. It does this for sites with [little use and many alerts, but not for installed web apps](https://blog.google/chromium/automatic-notification-permission/) | Add the page to the Home screen | Clearing Chrome's data still means setting up again |
| Someone holds the unlocked phone | A screen lock | They can approve, as today |
| The owner approves without reading | At most 5 requests an hour (ADR 0007) | This is up to the owner |
| A stranger guesses the secret | 32 or more characters from a generator. The gate checks the length, not the randomness | None that matters, if it is random |
| A mistake in the encryption or the page | The worked example in RFC 8291, and tests with hostile text in a real browser | Mistakes that tests do not show |

### If the secret leaks

All of this works from a phone. These were the steps on 2026-12-26. Follow [SETUP.md](../SETUP.md#if-owner_credential-leaks) instead: it looks at `main` before any new secret is added, and ADR 0019 replaces the wait in step 3.

1. Stop the gate (SETUP.md).
2. Change `OWNER_CREDENTIAL` and `WEBHOOK_SECRET`.
3. **Wait 24 hours** before starting it again. Approvals that the thief already gave cannot be taken back, and can last that long.
4. Set up the phone again, and check the list.
5. Never go back to a version from before the change, because the old secrets return with it.

## Not known until the phone is tested

- Whether alerts arrive at all from Cloudflare, and how fast, above all with the screen off and battery saver on.
- Which hosts Chrome uses. The trial shows this. Google's documentation names [`fcm.googleapis.com`](https://firebase.google.com/docs/cloud-messaging/network-configuration). Others are not confirmed.
- Whether the encryption fits in the Free plan's 10 ms of processing. It will be measured in the simulator first.

**If alerts do not arrive in the trial, this decision is dropped**, and Telegram is considered next.

## Consequences

- New addresses for the setup page, the approval page, and their script. One new secret, one setting, and one new database version for both databases.
- `NTFY_TOPIC` is no longer needed once Chrome is chosen. That removes the name someone could guess.
- ntfy stays in the code, and the local server keeps using it.
- After setting up again, Claude must make a new request. A retry with the same key sends no new alert.
- iPhones are not covered.

## Alternatives considered

- **Telegram bot.** Less to build. It is the next choice if the trial fails. Not first, because it adds an account that can approve, and Telegram could read every request.
- **ntfy's paid plan** (from $6 a month, from ntfy.sh's own [`/v1/tiers`](https://ntfy.sh/v1/tiers), read 2026-12-26). No code, but it costs money, and knowing the topic name would still be enough to approve.
- **Waiting for ntfy's limit to reset.** Rejected: others can use it up again on any day.
- **Another sending address.** Not available on the Free plan as far as we know, and changing addresses to avoid a limit would be unfair to ntfy.
- **Only a page, without alerts.** Rejected by the owner: they would have to keep checking it.
- **An Approve button on the alert.** Rejected for the reason in point 1. It could be added for short commands if a test shows how much text is always visible.
