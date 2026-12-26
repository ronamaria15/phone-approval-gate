# 0010: The trial page for one alert through Chrome

- **Status:** Accepted when the owner merges this. Temporary: task 2.5d replaces the page.
- **Date:** 2026-12-26

## Context

ADR 0009 depends on a trial: does an alert reach the owner's phone from Cloudflare, with the screen off? The trial must not store anything or change how approvals work. The phone may freeze or close the page once the screen is off, so the page cannot be what waits and sends.

Facts marked [CF] were read on 2026-12-26 in the source of [Cloudflare's documentation](https://github.com/cloudflare/cloudflare-docs). Each link goes to the published page.

## Decision

1. **Chrome says where to send.** When the owner allows notifications, Chrome gives the page an address that belongs to that one browser. The page passes it to the gate. That is how the gate knows which Chrome to alert.
2. **The page signs, and the gate only passes the signature on.** The page makes a throwaway key, signs one token that is valid for an hour, and sends the gate the token and the public half. The private key never leaves the page, and Chrome cannot export it. The page first removes any older subscription, because Chrome ties each one to its key. That would cancel an alert that still waits, so the page asks the gate about one before it does this.
3. **The push is empty.** Then there is nothing to encrypt, and nothing from a request can be in it. The service worker shows a fixed text, and a tap on the alert does nothing.
4. **The wait of 20 seconds runs in the Durable Object, after it has answered the page.** Work passed to the object's `waitUntil` goes on after the caller disconnects, for [up to 15 minutes](https://developers.cloudflare.com/durable-objects/api/state/#waituntil) [CF]. The same call in the Worker itself gets only [30 seconds](https://developers.cloudflare.com/workers/platform/limits/#duration) [CF], too close to 20 seconds plus 10 for the push service's answer.
5. **The object keeps the answer in memory for 10 minutes**, so that a page that slept, or was opened again, can ask for it. It has to keep itself awake for that: an object with nothing to do can be [removed after 10 seconds](https://developers.cloudflare.com/durable-objects/concepts/durable-object-lifecycle/) [CF]. Each alert uses about 80 GB-seconds, of [13,000 free each day](https://developers.cloudflare.com/durable-objects/platform/pricing/) [CF]. A restart or a deploy loses the answer, and perhaps the alert. The page then says that the gate has no result, and the owner tries again.
6. **Only `fcm.googleapis.com` is allowed**, compared as a whole host, over HTTPS and on the usual port. A redirect is not followed, and counts as a refusal. If Chrome uses another host, the page shows its name, and we look for a source before adding it.
7. **The alert is marked urgent and lives for an hour**, so an alert that battery saver holds back shows up as late, not as lost.
8. **Refusals are counted in `refusals` under the place `trial`**, with the same words as the other places, plus `push_host_not_allowed` and `already_waiting` (a second alert asked for during the wait). That needs no new database version. It adds 11 possible reasons, so at most 44 rows a day (ADR 0007). `OWNER_CREDENTIAL` sent to another address now counts as `other_credential`, or `exposed_credential` without HTTPS.
9. **A sent alert appears only in Cloudflare's log**, with the host and the status. The audit log holds requests and decisions, and this is neither. The push address and the keys are never logged or returned.

## Consequences

- `/trial`, `/trial.js`, and `/trial-worker.js` can be read by anyone once `OWNER_CREDENTIAL` is set. They hold nothing secret. Without it, all the trial's addresses answer 404.
- Whoever has the credential can only send this fixed alert for now. It becomes as powerful as approving in task 2.5d.
- "Accepted" means that Google took the alert, not that the phone showed it. Only the owner can see that.

## Alternatives considered

- **The page waits, then asks the gate to send.** Rejected: a sleeping phone may never ask.
- **The gate keeps the request open until it has sent.** Rejected: when the phone drops the connection, Cloudflare may cancel the work, and the page never learns the answer.
- **A Durable Object alarm.** Rejected: it survives a restart, but the push address would have to be stored.
- **The gate makes the key.** Rejected for the trial: it would hold a private key for no benefit.
