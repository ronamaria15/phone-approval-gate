# 0011: Set up one phone

- **Status:** Accepted when the owner merges this. ADR 0017 removes the signatures for ntfy (point 5).
- **Date:** 2026-12-26

## Context

ADR 0009 decided that only `OWNER_CREDENTIAL` can set up a phone, that one phone is active at a time, and that every signature names its setup. It left open how the gate knows which setup is active, how a setup shows that it works, and what Chrome needs to install the page. This is built for one owner with one phone. ntfy still sends the alerts.

Facts marked [GH] were read on 2026-12-26 in the project's source on GitHub.

## Decision

### Which phone is active

1. **The newest row in `phone_setups` is active, if its seal is valid.** The seal is an HMAC over the whole row, its number included, and `OWNER_CREDENTIAL`, with `WEBHOOK_SECRET` as the key. So:
   - Changing either secret ends the setup. No code has to notice the change.
   - Someone who can write to the database, but has no secret, cannot add a phone of their own or change the owner's.
   - The database alone does not help to guess `OWNER_CREDENTIAL`, because checking a guess also needs `WEBHOOK_SECRET`.
2. **If the newest setup is not valid, no phone is active.** The gate never looks at an older row. Otherwise, bringing back an old secret would also bring back an old phone.
3. **Finding the replaced phone and adding the new one is one transaction**, so of several simultaneous setups, the last one saved is active.
4. **The table is only added to.** Triggers refuse a change, a deletion, `INSERT OR REPLACE`, and any number but the next. They do the same for the gate's push key, which is made the first time it is needed. This is schema version 5, for both databases. The attack check tries six attacks on the two tables, so it now has 22. The version before this one ignores the new tables, so going back to it works.

### Signatures

5. **A signature for a setup covers a different kind of text** from one for ntfy. The first is a JSON list with the setup's id, and ends with `]`. The second always ends with a digit. So neither can pass for the other, whatever a caller puts in the fields. ntfy's signatures did not change.
6. **A valid signature from a setup that is not active gets 409, not 403.** Whoever has it proved something, so they are told the truth (ADR 0007). The refusal is logged on the request, with the setup's id. An id from an invalid signature is never logged, because a stranger could write anything there.

### Showing that it works

7. **The setup is saved first, and then the gate sends an empty test alert.** The page says whether Google took it. When Chrome has shown the alert, the service worker tells the page, so the page can say that it arrived.
8. **The phone that was replaced gets the same push.** An empty push has no text of its own, so both show: "A phone was set up for your gate. If this was not you, stop the gate now." (ADR 0012, point 11, has newer words.) If that fails, the setup still stands. Both pushes are handed to the object's `waitUntil`, so they go on if the caller disconnects (ADR 0010, point 4). Otherwise a thief could save a phone, hang up, and perhaps stop the warning.
9. **Each setup makes a new subscription**, because the reason to set up again may be that the old one died. The page checks the secret first, so a wrong one does not cost the phone its subscription. It gives up after 30 seconds without an answer from Google.

### Installing the page

10. **The page has a small manifest and two icons.** Chrome can install any page, but its source asks for a name, a start address, a display mode, and an icon before it counts as a web app ([check](https://github.com/chromium/chromium/blob/main/components/webapps/browser/installable/installable_evaluator.cc) [GH]). MDN lists the same, with icons of 192 and 512 pixels, and no service worker ([guide](https://github.com/mdn/content/blob/main/files/en-us/web/progressive_web_apps/guides/making_pwas_installable/index.md) [GH]).
11. **The service worker and the installed app cover the whole gate, not only `/setup`.** The approval page of task 2.5e then belongs to them too. A different scope later would mean a new subscription, so the owner would have to set up again.

## Consequences

- **Changing `WEBHOOK_SECRET` alone also ends the setup.** ADR 0009 did not ask for this. It is on the safe side: the owner sets up the phone again.
- **If both old secrets come back, for example with an older version, the newest setup made with them is active again**, unless a newer one was added since. The guide says never to go back past a leak.
- Refusals are counted under the place `setup`, which replaces `trial`. That is at most 10 reasons, one fewer than the trial had. `decide` has one new reason, for a request that is known and for one that is not.
- Someone with the database can read the push key and the phone's address, and send that phone an alert. That does not approve anything, because a signature needs `WEBHOOK_SECRET`.
- Someone with the database can also add a row that is not valid. Then no phone is active until the owner sets up again. That is a refusal, not an approval.
- **The seal does not protect against deleting the newest row.** Someone who can also drop the triggers could delete it, and an older setup made with the same secrets would be active again. The seal covers the number, so an older row cannot be moved to the top instead. Changing either secret ends every older setup.
- The tests show that both pushes are handed to `waitUntil`, not that Cloudflare would stop them otherwise. The simulator finishes them either way.

## Alternatives considered

- **A setup counts only after its test alert arrived.** Rejected: a stolen phone could then not be replaced while Google has a problem.
- **Send first, and save only if Google accepts.** Rejected for the same reason.
- **Storing a plain hash of `OWNER_CREDENTIAL` with each setup.** Rejected: a copy of the database could be used to test guesses.
- **Putting `OWNER_CREDENTIAL` into the signing key, with no seal.** Rejected: signatures would stop working, but the old phone would still count as active and get the next alert.
- **A column that marks the active setup.** Rejected: it would have to be changed, and the table must not allow changes.
- **A separate text for the replaced phone.** That needs an encrypted push, which is task 2.5e.
