# 0009: Alert the phone through Chrome, and approve on the gate's own page

- **Status:** Accepted when the owner merges this. Nothing is built yet.
- **Date:** 2026-12-26

## Context

In the first live test (task 2.6), the gate saved each request but ntfy refused every alert with `429, code 42908`: the daily message quota was used up. ntfy's free plan counts 250 messages a day by sender address ([limits](https://docs.ntfy.sh/publish/#limitations), and ntfy.sh's own `/v1/tiers`, read 2026-12-26). The gate had sent three or four. Cloudflare's customers share sending addresses, so others most likely used the rest. We cannot fix that from our side.

There is a second problem. Anyone who learns the ntfy topic name can read the working Approve links.

The owner has an Android phone with Chrome, wants a free solution, and must not have to keep checking a page.

## Decision

The gate sends a **web push** to Chrome on the owner's phone. The alert only says that something is waiting. Tapping it opens a page on the gate that shows the whole action, with **Approve** and **Deny**.

1. **Approve is on the page, not on the alert.** Android may cut off an alert's text, and we found no official figure for how much it shows. A long command could hide its harmful part. The page shows all of it. This costs the owner one more tap, but an accidental tap on the alert, or a tap on a locked phone, approves nothing.
2. **One phone is set up once.** The owner opens `/setup` in Chrome, enters a new secret, `OWNER_CREDENTIAL`, and allows notifications. The page never saves the secret.
3. **`OWNER_CREDENTIAL` is as powerful as approving.** Whoever has it can make their own device the one that receives requests. It must differ from every other secret, and Claude must never have it.
4. **A new phone replaces the old one, visibly.** The gate tells the old phone, keeps every setup in a table that is only added to, and never sends to more than one. Changing `OWNER_CREDENTIAL` disconnects the phone that was set up with the old one.
5. **The alert is encrypted for that phone** ([RFC 8291](https://www.rfc-editor.org/rfc/rfc8291)), so Google delivers it but cannot read it. It holds the request's id and signed links for viewing, approving, and denying. The signature check, expiry, and single answer stay as they are.
6. **The page treats the action as hostile text.** The agent wrote it. It is shown only as text, never as HTML, with the same escaping as today. The page loads no outside code, cannot be put inside another page, and removes the links from the address bar once read.
7. **The gate sends only to Chrome's push service.** The phone supplies the address to send to. The gate refuses any host that is not on a short list, so it cannot be used to call other servers.
8. **One channel at a time.** A setting chooses Chrome or ntfy. If Chrome fails, the gate does not fall back to ntfy, because that would send Approve links to a topic. It reports `notification_sent: false`, and Claude tells the owner in chat.
9. **The gate makes its own push signing key** and keeps it in its database, so the owner has no key to create. Reading it needs database access, which already allows worse (ADR 0008).

## Risks

| Risk | What limits it | What is left |
|---|---|---|
| Claude sets up its own device and approves itself | `/setup` needs `OWNER_CREDENTIAL`; the old phone is told; each setup is recorded | If the secret leaks, a thief can approve until it is changed. **This is the most serious risk** |
| A long command hides its harmful part | Approve is only on the page that shows everything | The owner must still read it |
| The agent's text attacks the page | Shown as text only; strict page rules; tests with hostile text | A browser fault |
| A stranger guesses the secret | At least 32 random characters; refusals are counted and limited (ADR 0007) | None that matters |
| A fake `/setup` page asks for the secret | The guide gives the exact address, and says it is needed only for setup | The owner could still be tricked |
| Android delays or drops an alert, for example to save battery | No answer means no; the guide covers battery settings; Claude can say in chat that it is waiting | The gate cannot know that an alert was never shown |
| Chrome's data is cleared, or the subscription ends | The push service then refuses, and `notification_error` says to set up again | Alerts stop until the owner does |
| Someone has the unlocked phone | A screen lock | Whoever holds it can approve, as today |
| The encryption is written wrongly | Tested with the worked example in RFC 8291 | A mistake that the example does not show |

## Not known until the owner's phone is tested

- How fast alerts arrive, above all with battery saver on.
- Which hosts Chrome uses for push. We confirmed only `fcm.googleapis.com`.
- Whether the encryption fits in the Free plan's 10 ms of processing. It will be measured in the simulator first.
- Whether Google limits Cloudflare's shared addresses. Mozilla's documentation says [Chrome has no limit](https://developer.mozilla.org/en-US/docs/Web/API/Push_API) on these messages for a site, but that is not a promise about the sender's address.

**If the last one fails, this decision fails too.** So task 2.5c starts with a small trial of sending to the owner's phone, before the rest is built on it.

## Consequences

- Two new addresses, `/setup` and `/review`, one new secret, and one new database version for both databases.
- `NTFY_TOPIC` is no longer needed when Chrome is chosen. That removes the topic name that someone could guess.
- ntfy stays in the code, so a setting can switch back. The local server keeps using ntfy.
- iPhones are not covered.

## Alternatives considered

- **Telegram bot.** Free, and less to build. Kept as the next choice if this fails. Not chosen because it adds an account that can approve, and Telegram could read every request.
- **ntfy's paid plan** (from $6 a month, read 2026-12-26). No code, but it costs money, and the topic name would still be enough to approve.
- **Waiting for ntfy's limit to reset.** Rejected: strangers can use it up again on any day.
- **Another sending address.** Workers on the Free plan cannot choose one. Changing addresses to avoid a limit would also be unfair to ntfy.
- **Only a page, without alerts.** Rejected by the owner: they would have to keep checking it.
- **An Approve button on the alert.** Rejected for the reason in point 1. Could be added for short commands if a phone test shows how much text is always visible.
