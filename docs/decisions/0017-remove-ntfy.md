# 0017: Alerts go through Chrome only, and ntfy is removed

- **Status:** Accepted when the owner merges this
- **Date:** 2026-12-28
- **Replaces:** points 12 and 13 of ADR 0009, point 5 of ADR 0011 as far as it is about ntfy, points 1 and 2 of ADR 0012, and point 12 of ADR 0014

## Context

ntfy was the first way to reach the phone. Its messages carried links that approve, so whoever knew the topic could approve. It also refused alerts from Cloudflare (ADR 0009). Alerts through Chrome have worked on the owner's phone since 2026-12-27. The live gate no longer uses ntfy, but its code could still accept an ntfy link if one setting changed.

On 2026-12-28 the owner decided to remove what the live gate does not use.

## Decision

1. **The gate sends alerts to one phone, through Chrome, and has no other way.** If that fails, the request waits and expires, which means no.
2. **Every decision must name the phone setup it was signed for.** The gate cannot make or check the older kind of signature, which named none. So an ntfy link gets `invalid signature` (403), even though it was made with the real key. The refusal is logged on the request. A request that waits after an alert through ntfy can no longer be answered. It expires.
3. **A signature counts only in the header.** One in an address is thrown away before anything is checked. The rest of the address is read only to log the refusal on the request it names.
4. **`ALERTS`, `NTFY_TOPIC`, `NTFY_TOKEN`, and `NTFY_SERVER` are not read.** They may stay in Cloudflare with any value, even a wrong one. The owner deletes them later (task 4.5).
5. **`OWNER_CREDENTIAL` is required.** Without it no phone can be set up, so nobody could approve. A gate that refuses everything and names the setting in its log is clearer than one that takes requests nobody can answer.
6. **The limits on what a request may hold stay** (1000 characters as shown, and 200 for the summary, ADR 0006). They were chosen for an ntfy message. They stay because the owner must be able to read everything on a phone.
7. **The local server takes requests, but nothing can be approved through it.** It has no phone setups, so it refuses and logs every decision. It is kept, in this state, only until task 4.2 removes it.
8. **The health check fails if merging was set up but is off.** The gate merges its own fixes, so the owner must hear of this at once. A gate that never had merging is healthy.

The database does not change. Neither do the signatures for a phone setup, so the owner's phone and the alerts on it go on working.

## Going back to an older version

- **With Rollback in Cloudflare, nothing else is needed.** A version brings its own settings back (ADR 0008), so the one before this has `ALERTS=chrome` and `OWNER_CREDENTIAL`. The phone stays registered.
- **Undoing this change on `main` is different:** it uses the settings of that day. The older code sends to ntfy if `ALERTS` is missing, and refuses everything if a setting is wrong. So before such a merge, check that `ALERTS` is `chrome`, and that `NTFY_TOPIC`, `NTFY_TOKEN`, and `NTFY_SERVER` are either not there or as they were.
- **An ntfy link that has not expired works again only in a version that uses ntfy.** With `ALERTS=chrome`, the older version refuses it too. No link lasts longer than 24 hours.

## Consequences

- A Phone gate page that was opened before the update can say that requests come through ntfy, because the gate no longer tells it the way. This is wrong, and ends when the page is closed and opened again.
- `PUBLIC_BASE_URL` now has one use besides the health check: it tells Google who sends the alert.
- Someone without an Android phone and Chrome cannot use the gate. Before, ntfy was a way.

## Alternatives considered

- **Keeping ntfy as a second way, switched off.** Rejected: code that can accept an approval is a risk even when a setting turns it off, and it must be tested and explained.
- **A special answer for old ntfy links, such as "no longer work".** Rejected: the gate would have to go on checking the old kind of signature only to refuse it.
- **Refusing everything while an old setting is still there.** Rejected: the gate merges its own fixes, so a forgotten setting could lock the owner out.
- **Removing the local server now.** That is task 4.2. Its rules must first be tested on the Worker.
