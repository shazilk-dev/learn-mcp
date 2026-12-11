https://learn-mcp-step-15.akn-shazil-2.workers.dev/mcp

# Step 15 notes: Events

Date built: 11 December 2026. Worker `learn-mcp-step-15` on my second Cloudflare account (`learn-mcp-2`). Neon branch `step-15` (child of `step-14`) in my Neon project for steps 14 to 20 and in its enterprise project.

## What I built

Stockroom's managers want to hear when something happens instead of asking every hour. I added the MCP **Events** extension (`io.modelcontextprotocol/events`) to the same server that already has orders, reports and Tasks. I built it with Claude as my coding partner.

- Two business events: `order.created` (carries order number, date, customer name, total, currency and line count, never the full customer record) and `sales.threshold_reached` (this month's sales passed the company's target; sent once per month and threshold).
- Four MCP methods: `events/list` (which events exist), `events/poll` (give me what happened after this cursor), `events/subscribe` and `events/unsubscribe` (a client gives a webhook URL and the server calls it).
- A normal tool, `list_recent_events`, so any client can read events even if it has no Events support.
- A third shared skill, `react-to-events`: events are data, skip an event id already handled, never write anything from an event alone.

## How it works (in my words)

1. When `create_order` (or a submitted draft) saves an order, the same database transaction also writes a row in `event_outbox`. If the order fails, the event is not written; if the order commits, the event is guaranteed to exist. This is the "transactional outbox" pattern.
2. A per-company counter row (`event_counters`) gives every event a number (1, 2, 3 ...). Taking the lock on that row means events commit in order, so a cursor like `e42` always means "everything after 42".
3. After commit, the server puts a small wake-up message on the `learn-mcp-step-15-events` queue. It holds only the tenant envelope (company, user, request id), never event data.
4. The queue consumer asks that company's Durable Object (`org:<orgId>:events`) for its webhook subscriptions, re-checks in D1 that each subscriber is still a member, reads the events after that subscription's cursor, and POSTs them signed with HMAC-SHA256 (Standard Webhooks headers). The cursor moves forward only after the receiver answers 2xx. So delivery is at least once, and the `webhook-id` equals the `eventId` so receivers can drop duplicates.
5. Poll is the plain fallback: a client calls `events/poll` with its cursor and gets the next events and a `nextPollMs`.

## Choices and trade-offs

- **Outbox in Neon, not in memory or a Durable Object.** The order and its event must commit together, and a Worker keeps nothing between requests (book 17.4).
- **One Durable Object per company, not per user.** Subscriptions belong to many users of one company and one order must fan out to all of them; per-user objects would need me to find every member's object. Cost: one object holds up to 50 subscriptions (10 per user).
- **Threshold "once per month and threshold" by a database unique key (`once_key`), not a flag in a Durable Object.** The database is the source of truth, so two orders landing together cannot both fire it.
- **Poll and webhook only, no `events/stream`.** A stateless Worker cannot hold a long-lived push connection. I documented this instead of faking it.
- **Error code -32027** for a bad callback endpoint, as in the proposal text. OpenAI's guide shows -32015, so the code is provisional in the spec; I chose the proposal's one.
- **Capability in two places.** I advertise `capabilities.events` (what ChatGPT reads) and `capabilities.extensions["io.modelcontextprotocol/events"]` (what the proposal says).
- **Webhook safety (SSRF).** Only `https`, no IP addresses, no local names, no redirects, 5 second timeout; the server first sends a verification challenge and the receiver must echo it. Error messages say why it failed but never echo what the endpoint answered.
- **Membership is re-checked at delivery time**, so a removed person stops getting events on the next delivery (chapter rule "authority at run time").
- **Bulk imports emit no `order.created`** (an import of 500 rows would flood subscribers). An import that takes the current month over the target still sends `sales.threshold_reached`. Known limit: there is no job that prunes old outbox rows yet. At demo size this is fine; for production I would add a retention job.

## How to run it

`npm ci`, `npm run typecheck`, `npm run test:worker`. With `.dev.vars` filled in (see `.dev.vars.example`): `npm run db:migrate:all`, then `npm run test:sql`.

## Tenant isolation

`event_counters` and `event_outbox` have forced row-level security on `org_id`; the connector role can only SELECT/INSERT (counters also UPDATE) and cannot TRUNCATE. The Durable Object name comes from the verified company id, never from tool input. A new block in `tests/tenancy/sql/cross-tenant.test.ts` ("business events never mix companies") proves that one company never gets another company's events or subscriptions, whatever cursor or argument it sends, and the isolation tests count the new tables and policies.

## Tests

On my PC: typecheck clean, 308 Worker tests pass (Workers runtime), 145 database tests pass on real Postgres (including the cross-company ones), the policy-search quality check passes. CI file: `.github/workflows/step-15.yml`.

## Client support status (checked 11 December 2026)

Source: the MCP [client support matrix](https://modelcontextprotocol.io/extensions/client-matrix) and [OpenAI's MCP Events guide](https://developers.openai.com/plugins/build/mcp-events).

- **Claude:** the matrix lists no Events support. Claude does not subscribe or poll, so events do not arrive on their own. `list_recent_events` shows them (`claude.png`), and the rest of the server works.
- **ChatGPT:** the matrix lists webhooks only, and OpenAI's guide says events work in Work chats. In a normal chat it did not subscribe: it said continuous monitoring is not available and offered an ordinary daily scheduled check (`chatgpt-2.png`). That daily check is a ChatGPT feature, not the Events extension. `list_recent_events` works there (`chatgpt.png`, `chatgpt-3.png`).
- **What my server logs show:** `events/list` was called once for each of my two companies, around the time they connected. There was no `events/subscribe` and no `events/poll`.
- So I cannot show a live event arriving in either app. Webhook delivery, the signature, the cursor and the retries are proved by tests (the receiver is a fake in the Worker tests).

## Who ran the tests

Both runs were real runs in the real apps, by hand, on 11 December 2026.

- Claude: run by me (Shazil), on my first account (shared database), in a normal claude.ai chat. I set the threshold to 5000, created two orders for Al-Madina General Store, then asked for recent events. Result: two `order.created` and one `sales.threshold_reached` (SO-0210, SO-0211; December sales 5,970 passed 5,000).
- ChatGPT: run by my brother Abdullah, on the "+enterprise" account (its own database). The same prompts, plus "Watch Stockroom for new orders and tell me when one arrives", and a new order SO-0212, after which `list_recent_events` showed 4 events.

## Screenshots

- `claude.png`: Claude creating the second order and listing the three events.
- `chatgpt.png`: ChatGPT listing the three recent events.
- `chatgpt-2.png`: ChatGPT's answer to "Watch Stockroom for new orders" (no Events support in a normal chat; a daily check instead).
- `chatgpt-3.png`: ChatGPT creating SO-0212 and listing four events.

## Session log: problems and how we solved them

- **Copying the step:** `rsync` is not installed in the build container, so I copied with `tar`. Step 14 was already on the `cf` CLI, so no `cf migrate` was needed.
- **Circular types:** `cloudflare.config.ts` refers to `exports`, and my queue handler inside the default export referred back to it, so TypeScript could not infer the type. Fix: a named function `onQueue(batch, env)`.
- **Durable Object RPC types:** passing `Record<string, unknown>` through the Durable Object turned into `never`. Fix: store `argsJson` as a string.
- **Isolation tests failed on the new tables** (policy count 20 vs 18, privileges). Fix: add `event_counters` and `event_outbox` to the company tables list, seed events, update the expectations.
- **Cross-tenant tests failed** because earlier tests had already written events for both companies. Fix: assert against each company's own rows, not absolute counts.
- **Research fixes** after reading OpenAI's Events guide: advertise `capabilities.events`, `webhook-id` = event id, verification failures without echoing the endpoint, constant-time challenge compare, `unsubscribe` returns `resultType: "complete"`, do not require the `Mcp-Name` header.
- **Second review on my PC found 5 real bugs, all fixed there:** (1) a poll could skip an event for ever; (2) a bulk import that crossed the sales target sent no alert; (3) a resumed subscription ignored the "not older than" limit; (4) the delivery status could report a delivery that never happened; (5) a backlog of more than 200 events waited for the next order instead of continuing.
- **A removed leftover:** the new Neon branches still had step 14's `tenants` routing row, so the enterprise company could not be set up (one database belongs to one company). I removed that old row in the step 15 branches only. Step 14 is untouched.
- **Hyperdrive limit:** my second Cloudflare account is now at 10 of 10 Hyperdrive configurations. Steps 16 to 20 need a third free account or another plan; this is a decision for the next step.

## Reflection

- **What I learned:** an event should be written in the same transaction as the thing that caused it (the outbox), numbered by a cursor, and delivered at least once, so receivers must tolerate duplicates. I also learned that a standard can be ahead of its clients: Claude and ChatGPT support Events very differently, so the server must also have a normal tool as fallback.
- **What was hard and how I got past it:** getting the ordering and the retries right (events must commit in order, and a cursor must move only after a successful delivery). A second review of the code found that a poll could skip an event; I fixed it and added a test for it. The other hard part was that I could not show a live push event in either app, so I proved delivery with tests and wrote the honest support status.
- **What I will learn next on my own:** how to add a retention job for old outbox rows, how to run a receiver of my own to watch a real signed webhook arrive, and how the final Events specification handles push streams.
