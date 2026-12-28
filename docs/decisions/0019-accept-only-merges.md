# 0019: The gate accepts only merges

- **Status:** Accepted when the owner merges this
- **Date:** 2026-12-28
- **Replaces:** the executor in ADR 0004 (points 2, 5, and 6), `/spend` and commands in ADR 0006 (points 1, and 6 to 9), point 3 of ADR 0014, and the wait of 24 hours after a leak in ADR 0009 (point 4 below says why)

## Context

The gate took any request, and the owner could approve it. But it carried out only merges. An executor could run approved commands, but the owner did not use it. So for a deploy, a deletion, or a message, Approve on the phone only told Claude "yes". Nothing made Claude ask, or do only what was approved. That is not what rule 2 promises: the code that performs an action enforces the gate.

On 2026-12-28 the owner confirmed that the gate accepts only merges, and that Claude asks about other actions in the chat.

## Decision

1. **A request is taken only if the gate will carry it out itself.** The type must be exactly `merge_pr`, merging must be on, and GitHub must say that the pull request is ready (ADR 0014). The database code refuses to save a request without GitHub's answer, so this does not depend on one check in one place.
2. **Anything else is refused before the owner is asked.** The answer says that the gate only merges, and that the agent should ask the owner in the chat. While merging is off, every request is refused, and so is a retry. The log of the request that the retry names says so, once a day.
3. **Such a refusal is counted, not listed,** as `not_a_merge` in `refusals`, in blocks after the first 100 a day (ADR 0007). No request exists that an event could belong to. The type is not stored, because the caller chose it. It creates no request, so it does not use up the limit on new ones, and a flood adds only a few rows. If it uses the idempotency key of a real request, that request's log says so.
4. **`/spend`, `SPEND_CREDENTIAL`, and the program that ran commands are gone.** The setting is not read, whatever it holds. The address answers 404. Only the merge spends an approval, right before it changes GitHub, once, and within 60 seconds of the answer.
5. **Old requests stay in the log.** One without a `merge_ready` entry can still be read and denied. The page shows no Approve for it and says why. `/decide` refuses an approval of it and logs that, even with a valid signature. `check_approval` answers `refused` for one that was approved before, never `approved`.
6. **A command is no longer shown in a form of its own.** An old request for one shows its exact params.
7. **`OWNER_ID` and `OWNER_NAME` are not read.** One gate has one owner, recorded as `owner`. A database with another id keeps it for its old decisions.
8. **The agent does not stay for the answer.** The owner asked for this on 2026-12-28: "I don't want Claude to wait for the approval and poll". It asks, says so in one message, and ends its turn. The gate merges without it, and it calls `check_approval` once, when the owner writes or something else wakes it.

The database does not change. The attack check keeps its 22 attacks. The three about spending keep their names, and now use the way that the merge spends, on a made-up request.

## While a new version starts

A merge that waits for an answer goes on in the new version. One that is interrupted ends as in ADR 0014: never tried again, and reported as not merged or not known. An old request of another type can no longer be approved. If the older half of a deploy still passes on a call to `/spend`, the newer half refuses it.

## Going back to an older version

- **With Rollback in Cloudflare, nothing else is needed.** A version brings its own settings back (ADR 0008).
- **Before undoing this on `main`, make sure that `SPEND_CREDENTIAL` is there,** with at least 32 characters, no spaces, and different from the other secrets. The older version refuses everything without it, merges too, so the gate could not merge the repair. Any new value works. `OWNER_ID` and `OWNER_NAME` may stay away.
- The older version can approve requests of any type again, also old ones that have not expired.

## Consequences

- Asking in the chat is only an instruction to Claude, as it was before. The gate no longer looks as if it enforced more.
- A gate without the settings for merging does nothing useful. `/health` still says `ok` if none of them is there, because then the owner has not set it up yet.
- Another kind of action can be added when the gate can carry it out itself. It needs its own design.

## Alternatives considered

- **Keeping other requests, with a label such as "this only tells Claude yes".** Rejected: the same button would sometimes enforce something and sometimes not, and a label is easy to miss on a phone.
- **Letting the gate run commands.** Rejected: a Worker cannot run programs, and whatever ran them for it would need far-reaching access. An approved command line also does not fix what a script contains (ADR 0004).
- **Keeping the executor for later.** Rejected: code that can use up an approval, and a credential for it, are a risk that nothing needs.
- **Letting the MCP library refuse a wrong type.** Rejected: it refuses before the gate sees the call, so nothing would be counted, and the agent would not learn what to do instead.
- **Marking old requests as denied or expired.** Rejected: the owner did not decide that, and the log must say what happened.
