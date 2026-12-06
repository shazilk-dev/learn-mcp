**Live MCP URL:** https://learn-mcp-step-07.akn-shazil.workers.dev/mcp (deployed 2026-12-06; answers 401 without a token, sign in from Claude or ChatGPT to use it)

# Step 07 notes: multi-tenancy

I built this step with Claude. These notes say what the server does, why, how to run it and what went wrong on the way. The design and its comparison of isolation models are in `TENANCY.md`.

## What I built

The Step 06 sales server, made multi-tenant on purpose.

- **One tenant context per request** (`src/tenant.ts`). The company and user come only from the verified token. The role is read from the membership table on every request, so a removed or demoted person loses access on the next call. No tool takes a company or user id.
- **A tenant router** (`src/router.ts`). A company with no row in the `tenants` table uses the shared Neon database. A company marked `enterprise` uses its own database through its own Hyperdrive binding. If the router can't say for sure, the request is refused. It never falls back to the shared database, and the dedicated database checks that it belongs to the company before any query runs.
- **Helpers for later steps.** `tenantKey` for KV keys, `tenantObjectName` for Durable Objects and a `TenantEnvelope` type for queue messages, Workflow runs, tasks and events.
- **Per-company settings** (migration 0010, `company_settings`): currency, first month of the fiscal year, a sales threshold and a daily limit on new orders. They are cached in KV as `org:<orgId>:settings` and the cache is cleared after an update.
- **New tools:** `list_my_companies`, `get_company_settings`, `update_company_settings` (admin only), `list_company_members` (admin only), `invite_member`, `remove_member` and `get_order`.
- **A resource,** `stockroom://orders/{orderNumber}`. It has no company in its address. Another company's order and a missing order give the same "not found" answer.
- **Two safety choices in the details.** `remove_member` deletes the membership with one SQL statement that only runs while the caller is still an admin, so two admins removing each other at the same moment can't leave a company with no admin. The daily order limit is read from Neon inside the order's own transaction, never from the KV cache.
- **Pages:** `/select-company` (pick a company when connecting) and `/invite` (accept an invitation).
- **Scripts:** `npm run db:migrate:all` migrates the shared database and every dedicated one. `npm run tenants:set` puts a company on a tier.
- **Not built:** per-company single sign-on (the step marks it optional). `TENANCY.md` section 8 explains how it would work.

## Setup

| What | Value |
| --- | --- |
| Neon, main project | branches `step-07` and `step-07-dev`, both made from `step-06` |
| Neon, second project `stockroom-enterprise` | branches `step-07` and `step-07-dev`. This is the dedicated database for the enterprise company |
| D1 | `learn-mcp-auth-07`, id `aceb9be9-d5f0-4788-ad49-455dd5d13327` |
| KV namespace | `learn-mcp-step-07-settings`, id `4eab7e4426b941c99ba9a723fa8a1ef5` |
| Hyperdrive (shared) | `learn-mcp-step-07`, id `85db71f448914a50bd7011fd21b064a8`, caching disabled |
| Hyperdrive (enterprise) | `learn-mcp-step-07-enterprise`, id `78bf5584d8eb473e883f0c5463f320a4`, caching disabled |
| Company "Shazil Traders" (shared tier) | `GCRCsiE2EyiyJAA6UR0YKZCHvDzeaojH` |
| Company "Abdullah Enterprise" (enterprise tier) | `nOHm3bMiKl3esROl0SZ56omTSbKitPuo` |

### How to run it

Connection strings and passwords never go into a chat or a commit.

1. Neon: make `step-07` and `step-07-dev` from `step-06` in the main project. Make a second project, `stockroom-enterprise`, with the same two branch names. Untick "Automatically delete branch after" when creating a branch.
2. Copy `.dev.vars.example` to `.dev.vars` and fill in `DATABASE_URL` and `DATABASE_URL_ENTERPRISE` with the owner strings of the two `-dev` branches (direct host, no `-pooler`).
3. `npm install`, then `npm run db:migrate:all`, then `npm test`.
4. Production: put the owner strings of the two `step-07` branches in `.env.production` and run `npm run db:migrate:all:prod`.
5. `npx wrangler d1 create learn-mcp-auth-07`, `npx wrangler d1 migrations apply learn-mcp-auth-07 --remote`, and `npx wrangler kv namespace create learn-mcp-step-07-settings`. Put the ids in `wrangler.jsonc`.
6. In each Neon project's SQL Editor on branch `step-07`, give `app_connector` a new password. Then create the two Hyperdrive configs with `--caching-disabled`, and put their ids in `wrangler.jsonc`.
7. Set the signing secret and deploy:
   `node -e "process.stdout.write(require('crypto').randomBytes(32).toString('base64url'))" | npx wrangler secret put BETTER_AUTH_SECRET`
   then `npm run deploy`.
8. Sign up in Claude or ChatGPT. Find the company ids with `npx wrangler d1 execute learn-mcp-auth-07 --remote --command "SELECT id, name FROM organization"`.
9. Put the enterprise company on its database before seeding: `npm run tenants:set:prod -- --org <id> --tier enterprise --binding HYPERDRIVE_ENTERPRISE`. Then seed each company: `npm run db:seed:mine:prod -- --org <id>`, and for the enterprise one add `--target HYPERDRIVE_ENTERPRISE`.

### How to check which database a company used

- Each tool call writes one log line with `tenant` (`org:<orgId>`), `requestId`, `db` (`shared` or `enterprise`), `tool`, `outcome` and `ms`. It never contains rows. Watch it with `npx wrangler tail learn-mcp-step-07`.
- I also read the production databases with read-only queries after testing. The result is below.

## Test results

Latest run on my PC (2026-12-06):

| Check | Result |
| --- | --- |
| `npm run typecheck` | passed |
| `npx vitest run` (Worker tests) | 90 of 90 passed |
| `npm run test:sql` against the two `step-07-dev` Neon branches | 66 of 66 passed (about 4 minutes), including the 13 two-database cross-tenant tests in `tests/tenancy/sql/` |
| `wrangler deploy --dry-run` | built (707 KiB gzip) |

The planted bugs (9 of them) and which test caught each one are in `TENANCY.md` section 9.

## What I checked after testing in Claude and ChatGPT

I read both production databases with read-only queries:

| Database | Shazil Traders | Abdullah Enterprise |
| --- | --- | --- |
| Shared Neon database | 210 orders, newest SO-0210 (the one I made in Claude) | no rows at all |
| Enterprise Neon database | no rows | 209 orders, newest SO-0209, currency USD |

So the order I made as Shazil Traders is only in the shared database, and Abdullah Enterprise's rows and its USD setting are only in its own database.

## Testing in Claude and ChatGPT

Two accounts, two companies. First I used Claude as "Shazil Traders" (shared tier) and ChatGPT as "Abdullah Enterprise" (enterprise tier). Later I swapped them, so each company was seen in both apps.

What happened:

1. In Claude I asked which company I am in and what its settings are. It said Shazil Traders, admin, PKR, and told me to reconnect to work in another company.
2. In Claude I created an order for Daily Needs, 3 units of Basmati Rice 5kg. It was SO-0210, total 5,970 PKR. Then I asked it to open that order and it showed the order.
3. In ChatGPT, signed in as the enterprise company's admin, I asked which company I am in. It said Abdullah Enterprise. I asked for SO-0210 and got "Order not found". That is the cross-company refusal.
4. In ChatGPT I asked for the 5 latest orders. It showed SO-0209 down to SO-0205 in USD, and SO-0210 was not there.
5. I invited the second account to Shazil Traders as a member. After it joined and reconnected to Shazil Traders, "Change the currency to EUR" was refused: the account does not have company administrator privileges.
6. I removed that member from Shazil Traders. The next call from ChatGPT was refused and the app told me to reconnect. After reconnecting and choosing Abdullah Enterprise, listing orders worked again.
7. I swapped the accounts. In Claude, signed in as Abdullah Enterprise, "Open order SO-0210" reported that the order was not found in that company (the tool call is shown as failed). In ChatGPT, signed in as Shazil Traders, the same request found SO-0210 (PKR 5,970, Daily Needs).

| Shows | File |
| --- | --- |
| Claude: company, settings and the new order SO-0210 | `claude.png` |
| Claude: opening SO-0210 | `claude-open-order.png` |
| ChatGPT: Abdullah Enterprise, and SO-0210 not found | `chatgpt.png` |
| ChatGPT: its own 5 latest orders | `chatgpt-orders.png` |
| ChatGPT: a member's currency change refused | `member-refused.png` |
| Claude as Abdullah Enterprise: SO-0210 not found | `claude-abdullah.png` |
| ChatGPT as Shazil Traders: SO-0210 found | `chatgpt-shazil.png` |

I did not take a screenshot of step 6 (the removal). In some screenshots a small scroll arrow covers a few words of the last message. The text around it is readable.

## Problems we hit and how we fixed them

### While building

| Problem | Cause | Fix |
| --- | --- | --- |
| The tests would not start | The `compatibility_date` of the step (2026-12-05) was newer than the Workers runtime that came with the old Wrangler | Updated to Wrangler 4.171.0 and `@cloudflare/vitest-plugin` 1.10.3 |
| Old tests failed after the router was added (503s, extra transactions) | Each request now also looks up the company's tier and settings | The fake database answers those lookups separately, and the tests look at the last transaction and only the tool queries |
| `members.ts` did not type-check | The Better Auth organization adapter wants a more general context type than our auth instance has | A cast with a comment explaining that it is the same object |
| No test failed for two planted bugs (a missing company filter on the order resource's query, and `remove_member` without its own admin check) | Nothing exercised those two paths | I added the resource to the query check and wrote a "stale admin" test. Now both are caught |
| The real Neon run printed a deprecation warning | Some tools sent two queries at once on one transaction's single connection, which the next major `pg` will not allow | They run one after another now. The warning is gone and all 66 SQL tests still pass |
| npm could not reach the registry for a while (a certificate error) | Something on my network was in the way | I did not turn off any security check. For the temporary test database I used a package that was already in npm's cache |

### While deploying and testing

| Problem | Cause | Fix |
| --- | --- | --- |
| Hyperdrive said "Invalid database credentials" | The password in my command was not the one set on the `step-07` branch | I pasted that output into the chat by mistake, so the password was no longer private. I made a new password for each database, set it with a PowerShell variable and clipboard copy (so I never see or type it), and created the Hyperdrive configs again |
| The chat apps could not open an order by its number | The order is a resource template, and the chat apps do not open those from a conversation | Added the read-only `get_order` tool. It takes only the order number and gives the same "not found" answer as the resource |
| Company names showed my email address | I left the name field empty when signing up, so the company was named after the email | Renamed the two companies to "Shazil Traders" and "Abdullah Enterprise" in D1 before taking screenshots |

## In my words

- **Why the company comes from the token and not from a tool argument.** A model can be steered by any text it reads. If a tool accepted a company id, a message hidden in a document could make it ask for another company's data. The token was checked at sign-in, so it is the only thing the server trusts.
- **Why the role is read from the database on every request.** A token keeps working until it expires. If I only trusted the role inside it, someone who was removed or demoted would still have access for a while. Reading the membership table each time makes removal work on the very next call.
- **Why the router never falls back to the shared database.** If an enterprise company's record is broken and the router quietly used the shared database, its new orders would go to the wrong place and nobody would notice. Refusing the request is a safer way to fail.
- **Why only the enterprise route is cached.** If "shared" were cached, a company that just moved to its own database could keep writing to the old one until the cache ran out. A stale "enterprise" answer is harmless, because the dedicated database checks that it belongs to the company before it runs any query.
- **Why we test both the query and the database.** When I removed the `org_id` filter from a query, nothing leaked, because row-level security still hid the other company's rows. The query check noticed the missing filter. Each layer catches a mistake in the other.
- **Why the dedicated database checks its own `tenants` row.** Wrong wiring (a binding that points at another company's database) or a stale cache entry would otherwise send a company's queries to the wrong place. The database itself says whether the company belongs to it.

## Reflection

**What was hard.** Proving that companies stay apart, in more than one place at once. The data can be in two databases, the tier can change, and the routes and settings are cached. Every layer needed its own test that could fail. Setting up real Neon, Hyperdrive and passwords without putting a secret in a chat was also hard, and I made one mistake there.

**How I got past it.** We broke the code on purpose, nine ways, and checked that a test failed each time. Two bugs went unnoticed at first, so we wrote tests for them. For the secrets, I used a PowerShell variable so a password is never shown, and replaced the one I leaked.

**What I'll learn next on my own.**

- How to move an existing company's data from the shared database to a dedicated one, safely and with checks
- How Hyperdrive's and Neon's free-plan limits change as I add steps
- Single sign-on per company, which I skipped
- Whether a Durable Object name built with `tenantObjectName` keeps companies apart as well as the database does

## Acceptance test

Done. My brother Abdullah, not the AI, ran his part of the test (told to me on 2026-12-06). He used the "Abdullah Enterprise" account.

What he tried: in ChatGPT he asked which company he is in, asked for order SO-0210 (made in the other company) and got "not found", and listed his 5 latest orders. As a member of my company he tried to change the currency and was refused. In Claude he asked for SO-0210 too and got "not found". He told me he understood it and that it was easy. I did not record any issues.
