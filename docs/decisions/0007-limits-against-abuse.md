# 0007: Limits that never lock out the owner

- **Status:** Accepted
- **Date:** 2026-12-26

## Context

The gate will have a public address, so anyone can send it anything. Three kinds of flood matter:

- **A stranger's**, which can use up Cloudflare's free daily allowance and fill the log.
- **An agent's.** Whoever holds the request credential can ask the owner again and again. A tired owner is more likely to press Approve by mistake. One HTTP call to `/mcp` can also hold many tool calls, so counting HTTP calls is not enough.
- **An oversized request**, which can use up memory.

A limit can also do harm. If strangers and real callers shared one, a stranger could use it up and lock the owner out.

Cloudflare facts below were read in its documentation source on GitHub on 2026-12-26. "Measured" means in Cloudflare's local simulator, not the live service.

## Decision

### Who is limited, and how

| Who | Limit | What happens past it |
|---|---|---|
| A caller with no valid credential or signature | 100 refusals a day at each address | 429 instead of 401, 403, or 400, and the log uses blocks (below) |
| The request credential: new questions | 5 in any hour, and 20 in any 24 hours | The tool returns an error. Nothing reaches the phone |
| The request credential: checks and retries | None are accepted while the audit log has 1200 events in the last hour | `check_approval` answers `rate_limited`, and a retry gets an error |
| Either credential | 32 KB for each request body | 413 |

1. **A valid credential or signature is checked first and never meets a stranger's limit.** During a flood, the agent can still ask, the owner can still decide, and the executor can still spend. The signature is what matters, so it is fine that the phone's network address changes.
2. **No address is used or stored.** Claude's calls come from Anthropic's servers, and many people can share one address. Limiting by address could block the real agent, and an attacker can use many.
3. **The limit on questions is per tool call and in the database.** It holds for a batch and after a restart. The owner expects about 5 requests a day, so 20 leaves room for a busy day.
4. **1200 events an hour** is enough to check 5 requests every 15 seconds. Checks stop there, but new questions, decisions, and spends do not.
5. **Every limit means no.** A check over the limit says `rate_limited` even if the request was approved. The remote executor treats 429 as a refusal and runs nothing.
6. **The limits are in `ApprovalStore`**, so the local server has the same ones on questions and checks. It reaches the same phone. The size limit and the 429 are only in the Worker.

There is no new table, because everything is worked out from rows the gate already keeps. So there is no new schema version.

### How a flood is logged

ADR 0006 counts each refusal, which writes one row each time. Now, for each day, place, and reason:

- The first 100 refusals are counted one by one, as before.
- After that, one more on `<reason>_x100` stands for **up to 100** refusals. After 100 of those, `<reason>_x10000` is used, and then `<reason>_x1000000`.
- The block is written **before** the refusals it covers. If the gate restarts, the rest of a block is forgotten and a new one is opened. So the log can say too many, but never too few.

Each reason has its own count, so a flood of one cannot hide another.

**Refusals of a real request** (a forged decision or a refused spend) still go in the audit log. A count beside them, `known_request_<reason>`, stops them from filling it: after 100 a day for one reason, only the count goes on, in blocks. This changes point 12 of ADR 0006. What is given up is which request each later attempt named, and when.

This does not weaken rule 4: every refusal is still covered by something in the log before the caller gets an answer. With about 36 possible reasons, a day adds at most about 150 rows to `refusals`, however large the flood.

### The size limit

- The gate counts bytes as they arrive and stops at 32 KB. It ignores the `Content-Length` header, which a caller can leave out or get wrong.
- It checks the credential first, so **a stranger's body is never read**. `/decide` never reads a body at all, from anyone, so a large one there is ignored.
- The phone can show 1000 characters, plus a 200-character summary (ADR 0006). With every character written as a six-character escape, that is about 8 KB. A test sends one. Only a request padded with spaces or extra data could be larger.

## What a flood can still do

- **Use up the day.** The Free plan allows [100,000 Worker requests a day](https://developers.cloudflare.com/workers/platform/limits/#daily-requests) (checked 2026-12-26). Every request counts, even a refused one, and code cannot prevent that. It takes a little over one request a second for a day. The gate then stops until 00:00 UTC. Nothing runs, but nothing can be approved either.
- **The request allowance is now the only one a stranger can use up.** The plan also allows [100,000 object requests, 5 million rows read, and 100,000 rows written a day](https://developers.cloudflare.com/durable-objects/platform/pricing/) (checked 2026-12-26). A refusal used to write one row, and now writes about one for every 100. Everything the limits allow in a day, from all callers together, comes to about 71,000 rows written.
- **We did not try to save object requests.** Each refusal still uses one, because only the object can write the log. The two allowances are the same size, so saving one would not keep the gate open longer.
- **A stolen request credential can use up the 20 questions**, and the real agent must then wait. The gate cannot tell them apart. Replace the credential.
- **If the owner moves the gate to their own domain**, a Cloudflare rate limiting rule could stop some floods before they reach the Worker. The Free plan has [one such rule, counting by address over 10 seconds](https://developers.cloudflare.com/waf/rate-limiting-rules/) (checked 2026-12-26). We have not tried it, and the gate does not depend on it. On a route, also choose [fail closed](https://developers.cloudflare.com/workers/platform/limits/#daily-requests) (checked 2026-12-26), so that requests over the daily limit get an error page and do not skip the Worker.

## Consequences

- **Task 2.5 has nothing new to deploy or set up** for these limits.
- If a caller's credential is wrong, it may see 429 instead of 401 later in the day. Once corrected, it works at once.
- An agent that asks more than 5 times in an hour must wait. Retries with the same idempotency key do not count as new questions.

## Alternatives considered

- **Cloudflare's [rate limiting binding](https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/)** (checked 2026-12-26). Rejected: its counts are approximate and separate in each Cloudflare location, it adds a setting to deploy, and the page does not say which plans include it. The same page advises against limiting by address.
- **Counting in memory.** Rejected as the only limit: an idle object can be [removed from memory after 10 seconds](https://developers.cloudflare.com/durable-objects/concepts/durable-object-lifecycle/) (checked 2026-12-26), so short bursts with pauses would never reach the limit.
- **Refusing batches of calls.** Not needed, because the limits are per tool call. Newer versions of MCP [removed batches](https://modelcontextprotocol.io/specification/2025-06-18/changelog) (checked 2026-12-26), but an older client may still send them.
- **Not logging after a limit.** Rejected: it would weaken rule 4.
- **Saving counts from memory every few seconds.** Rejected: a restart would lose refusals.
