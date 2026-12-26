# 0012: Real alerts through Chrome, and the approval page

- **Status:** Accepted when the owner merges this
- **Date:** 2026-12-26

## Context

ADR 0009 decided that Chrome gets an encrypted alert, that a page shows the whole request, and that only a button on that page decides. It left open how the owner chooses Chrome, how the page gets its data, and how the pieces prove who they are.

Facts marked [SW] were read on 2026-12-26 in the [Service Worker specification](https://github.com/w3c/ServiceWorker/blob/main/index.bs). "Measured" means in Cloudflare's local simulator.

## Decision

### Choosing the channel

1. **One setting, `ALERTS`, is `chrome` or `ntfy`.** Without it, ntfy. Capital letters and spaces around the word are ignored, because a phone's keyboard adds them. Any other value makes the gate refuse everything, because a wrong guess would send alerts where the owner does not look. The setup page shows which channel is in use.
2. **With Chrome chosen, no ntfy sender exists in the running gate**, and a valid ntfy signature gets 409 and an entry in the log. An `NTFY_TOPIC` that is still there must still be valid and different from the other secrets, so that going back is safe.

### Signatures

3. **Viewing has its own kind of signature.** It covers another kind of list than an answer does, so neither can pass for the other. The alert carries three: to view, to approve, and to deny.
4. **The page sends a signature in the header `Authorization: Signed ...`, never in an address**, not even that of its own calls. A page of another site can make Chrome send an address, but not this header, unless the gate allows it, and it never does. A setup named in an address is ignored, so a phone's signature works only in the header. ntfy's buttons still use the address.
5. **`/approve/show` gives only the text, the status, and the expiry**, to a valid signature from the active setup. Its refusals are counted under the place `approve`, with other words than those of `/decide`. That adds at most 9 reasons to those in ADR 0007. A view that succeeds is not logged, because it is neither a request, a decision, nor a refusal.

### The alert and the page

6. **The alert's data stays inside the alert.** The service worker hands it to the page by message when the owner taps. After a reload, the page reads it from the alerts that are still shown. Nothing is written to storage. So the alert stays until the page knows, from the gate, that the request is answered or expired.
7. **One request is on the screen at a time.** The others are buttons below it. With several and no tap, the page asks which one, and never guesses.
8. **A press always ends in words on the page.** If there is no answer from the gate, the page says that it does not know, and lets the owner press again. The gate counts only one answer. After "already answered", it asks the gate again and shows what is recorded.
9. **What continues a long line is indented.** Otherwise a long command could be made to wrap so that a piece of it looks like the line `Type:` or `Target:`.

### Phones that are set up already

10. **The service worker keeps its address and scope, so the setup stays.** Opening any page of the gate makes Chrome look for a new version of it [SW], and the new one takes over at once. After a push alone, Chrome looks only if its last look was more than 24 hours ago [SW], and only for the next push. The old version would show a request as "A phone was set up for your gate", which is the warning about a thief. So the guide has the owner open their own icon before they choose Chrome, and that page says when the script is up to date.

### Encryption

11. **It uses `node:crypto`, and no new package.** It is about 20 lines, and the test has the example from RFC 8291. We also decrypted the gate's alerts with another implementation, the npm package `http_ece` 1.2.3, by hand.
12. **It is fast enough.** Encrypting and signing one alert took about 0.25 ms on average, over 1000 (measured), of the Free plan's 10 ms. An alert is 432 bytes, of 4096 allowed. The size does not depend on the action.

## Consequences

- An old alert from a phone that was set up again says that its setup is not active. The owner must swipe it away.
- If the alert is swiped away before an answer, the request can no longer be answered. It expires, which means no. The agent must make a new request.
- If the owner goes back to ntfy, alerts that Chrome already shows can still be answered, and ntfy links that have not expired work again.
- Google learns when alerts are sent and how large they are, which is always the same.
- The empty push of a new setup did not change, because a phone with the older service worker must also understand it.

## Alternatives considered

- **Putting the request's text in the alert's data.** Rejected: the page would then show what was sent, not what is stored.
- **The signatures in the page's address, or after a `#`.** Rejected in ADR 0009: Chrome's history can be copied to the owner's Google account.
- **Showing all waiting requests under each other.** Rejected: it is too easy to press the button of the wrong one.
- **Keeping the data in `sessionStorage` for a reload.** Rejected: a working Approve signature would lie in storage.
- **The npm package `web-push`.** Rejected: we need one function of it, and a package that handles Approve signatures is more to trust.
- **A phone set up again for this version.** Not needed, and the owner has already done it once.
- **A test in a real browser on every run.** Cloudflare's build machine has no browser. The tests run the real scripts against the real gate with a stand-in for the phone. The page with hostile text was checked by hand in Chromium.
