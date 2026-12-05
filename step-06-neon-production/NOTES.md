**Live MCP URL:** https://learn-mcp-step-06.akn-shazil.workers.dev/mcp (deployed 2026-12-04; answers 401 without a token, sign in from Claude or ChatGPT to use it)

# Step 06 notes: production data tools on Neon

I built this step with Claude. These notes say what the server does, why, how to run it and what went wrong on the way.

## What I built

The Step 05 sales server, made ready for real use.

- **Hyperdrive.** The Worker reaches Neon through Hyperdrive, using `pg` 8.23.1 and a `HYPERDRIVE` binding. Query caching is off. The Neon serverless driver is gone.
- **Two database roles.** `neondb_owner` runs migrations and the seed. The Worker logs in as `app_connector`. This role is created with SQL in migration 0006, so it has no `BYPASSRLS`. It can read and add orders, but it can't delete anything, use `TRUNCATE` or change the schema.
- **Row-level security.** All 10 company tables have it turned on and forced. Each policy is `TO app_connector` and uses both `USING` and `WITH CHECK` (migration 0007).
- **`forTenant`.** Every tool call is one transaction: `BEGIN`, then `set_config('app.tenant_id', $1, true)` with a 3-second time limit, then the queries, then `COMMIT` or `ROLLBACK`. The code is in `src/db.ts`.
- **New tools:**
  - `list_orders` shows orders one page at a time, using a cursor.
  - `get_sales_summary` gives the top groups, one "everything else" row and the total.
  - `find_customers_and_products` turns names into ids.
  - `create_order` saves a whole order in one transaction. It copies the list price into `unit_price`, takes the next `SO-` number from `order_counters` and records who created it.

## Setup

| What | Value |
| --- | --- |
| Neon branches | `step-06`, a child of `step-05` (I checked this in the Neon Console on 2026-12-05), and `step-06-dev`, made from `step-06` as a throwaway |
| D1 | `learn-mcp-auth-06`, id `2bb5a209-9002-4f60-9cfc-5f8a8c77c2ea` |
| Hyperdrive | `learn-mcp-step-06`, id `c68394cb063a4a0bb97ad202f3de47a1`, caching disabled |
| My company id | `dmxtbpi6kWnxwMhjrpGZfYEBZd4bgoZ6` |

### How to run it

Connection strings contain passwords, so I type them myself and never paste them into a chat.

1. Neon Console: create branch `step-06` from `step-05`, then `step-06-dev` from `step-06`.
2. Before migrating, run this in the Neon SQL Editor on `step-06-dev`. It must say `t`:
   `SELECT rolbypassrls FROM pg_roles WHERE rolname = current_user;`
3. Fill in `.dev.vars` with the owner string for `step-06-dev` (see `.dev.vars.example`).
4. Run `npm install`, then `npm run db:migrate`.
5. In the Neon SQL Editor on `step-06-dev`, run `ALTER ROLE app_connector WITH LOGIN PASSWORD '<new password>';`. Make a URL-safe password with
   `node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"`
6. Create `.env` with `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE`. This is the `app_connector` string for `step-06-dev`, using the direct host.
7. Run `npm test`, then `npm run test:sql`.
8. Production: create `.env.production` with the owner string for `step-06`. Run `npm run db:migrate:prod`, then do step 5 again on `step-06` with a different password.
9. Run `npx wrangler d1 create learn-mcp-auth-06`, paste the id into `wrangler.jsonc`, then run `npx wrangler d1 migrations apply learn-mcp-auth-06 --remote`.
10. Run `npx wrangler hyperdrive create learn-mcp-step-06 --caching-disabled --connection-string="<app_connector direct string for step-06>"` and paste the id into `wrangler.jsonc`.
11. Run `npx wrangler secret put BETTER_AUTH_SECRET` with a new random value.
12. Run `npm run deploy`. Sign up in Claude, find your company id, and run `npm run db:seed:mine:prod -- --org <id>`.

### How to check that requests go through Hyperdrive

- `npx wrangler hyperdrive get <id>` shows caching disabled.
- In the Cloudflare dashboard, open Hyperdrive, then `learn-mcp-step-06`, then Metrics. The query count goes up after using the tools.
- `npx wrangler tail learn-mcp-step-06` shows one line per tool call: `{ tool, org, outcome, ms }`. It never shows rows.

## Test results

Latest run on my PC (2026-12-04):

| Check | Result |
| --- | --- |
| `npm run typecheck` | passed |
| `npm test` | 52 of 52 passed |
| `npm run test:sql` against `step-06-dev` | 51 of 51 passed (about 3 minutes; `pg` printed a deprecation warning about overlapping `client.query()` calls) |

Earlier, in the build environment on Postgres 16 with a local `neondb_owner` role set up like Neon's, both suites passed (51 each), `wrangler deploy --dry-run` built, and `wrangler dev` as `app_connector` ran sign-up, `list_orders`, `find_customers_and_products`, `create_order` and `get_sales_summary`.

## Planted bugs (lesson 19.12)

We planted each bug on its own, ran the tests, and removed it. All tests passed again afterwards.

| # | Planted bug | What happened in the database | Caught by |
| --- | --- | --- | --- |
| 1 | `list_orders` with no `WHERE o.org_id = $1` | Nothing leaked: row-level security still filtered, and the SQL tests passed | Query check: "every query that touches a company table filters on org_id = $1" failed |
| 2 | `order_items` policy changed to `WITH CHECK (true)` | Company A could insert a line into company B's order | Data matrix "WITH CHECK refuses writing a row for another company", and the role check on the policy |
| 3 | `get_sales_summary` ran its queries on a second connection outside `forTenant` | It failed closed: with no company set, the role sees no rows | Query check: "ran outside forTenant" listed every summary query |

## Testing in Claude and ChatGPT

In ChatGPT, use the URL ending in `/mcp`. Prompts:

- "Show me our 10 most recent orders." Then "Next page."
- "List orders from Khyber Wholesale in October 2026."
- "Summarize sales by product for the last 3 months."
- "Create an order for City Mart: 2 Sella Rice 5kg and 5 Nimko Mix 400g." The model looks up the ids, asks me to confirm, then creates it.
- "Show me the newest order again."

Screenshots in this folder:

| Shows | Claude | ChatGPT |
| --- | --- | --- |
| Order created | `claude.png` (SO-0211) | `chatgpt.png` (SO-0210) |
| First page of orders | `claude-page1.png` | `chatgpt-page1.png` |
| Second page (SO-0201 to SO-0192) | `claude-page2.png` (the cursor shows in the tool line) | `chatgpt-page2.png` |
| Preview before creating | `claude-confirm.png` | `chatgpt-confirm.png` |
| Filter by customer and month | | `chatgpt-filter.png` |

Cloudflare dashboard:

- `worker-overview.png`: the Worker with its two bindings, `AUTH_DB` (D1) and `HYPERDRIVE`.
- `hyperdrive-metrics.png` (last 24 hours on 2026-12-04): 119 queries, 0 errors, 23 ms latency. 70 are counted as Transaction, 23 as Cache disabled and 26 as Uncacheable. Cache Hit and Miss are both 0, so nothing came from a cache.

SO-0210 and SO-0211 are the same City Mart order, made once from ChatGPT and once from Claude. This is expected: `create_order` makes a new order every time, and the server has no delete tool.

## Problems we hit and how we fixed them

### While building

| Problem | Cause | Fix |
| --- | --- | --- |
| The Worker's role must not skip row-level security | A role made in the Neon Console joins `neon_superuser`, which has `BYPASSRLS` | Migration 0006 creates `app_connector` with SQL (`NOLOGIN NOBYPASSRLS`). Its password is set per branch in the SQL Editor |
| Local runs and tests need a Hyperdrive connection string | `wrangler dev` reads it from `.env`, not `.dev.vars` | Put it in `.env`. `vitest.config.ts` sets an unused dummy value, because Worker tests never open a real connection |
| Setup commands had `<...>` placeholders | They must be replaced with real values, and some password characters break a connection string | Replace every placeholder and use URL-safe passwords |
| Planted bug 3 was not caught at first | The query check did not track which connection ran each query | The fake database records a connection number per query, and the check follows each connection's transaction |
| The data matrix raised false alarms | One question can rightly return no rows for some periods, and a number used to spot the other company's data can also appear in real revenue | Gave that question its own test period and removed the number from the pattern |
| Two SQL tests failed against real Neon (about 150 to 300 ms per query) | A 200-transaction test was too slow, and 20 orders created at once waited on the order counter lock past 3 seconds | Cut the test to 60 transactions, took the lock as late as possible, and let tests use a longer time limit. Production stays at 3 seconds |

### While deploying and testing

| Problem | Cause | Fix |
| --- | --- | --- |
| Which passwords are safe in a connection string? | `openssl rand -base64 32` can produce `+`, `/` and `=`, which can break a `postgresql://` URL | Use `base64url` for database passwords. `BETTER_AUTH_SECRET` can keep those characters |
| The first deploy turned on Preview URLs | `preview_urls` was not set, so extra public addresses pointed at production data | Set `"preview_urls": false` and redeployed |
| The consent page said the app "cannot change anything" | The text was not updated when `create_order` was added | It now says the app can read sales data and create orders when asked, but cannot edit or delete records |
| The production seed failed with `read ECONNRESET` | The network dropped while connecting, before any row was copied | Ran it again and it worked. The seed is one transaction and skips existing rows |
| In Claude, "Next page" did not use the cursor | `list_orders` mentioned `next_cursor` in its text but only put the value in `structuredContent`. Claude fetched 20 orders instead, which could never reach past 50 | The text now prints the cursor, with a new test. After redeploying, Claude passed the cursor |
| Two identical City Mart orders | I created the same order in ChatGPT and in Claude | Left as demo data |

## In my words

- **What Hyperdrive does, and why caching is off.** Hyperdrive keeps database connections ready, so each short request doesn't have to open a new one to Neon. Caching is off because a cache looks at the query and its values, not at the company set for the transaction. So the same query from two companies could return one company's cached rows to the other.
- **Why the Worker's role is made with SQL, not in the Neon Console.** A role made in the Console gets `BYPASSRLS`, so row-level security would not apply to it. A role made in SQL with `NOBYPASSRLS` always has to follow the policies.
- **What `true` in `set_config(..., true)` protects against.** It keeps the company setting only until the transaction ends. Connections are reused, so without it the next request could still run as the previous company.
- **Why the query check caught planted bug 1 and the data matrix did not.** When the `WHERE org_id` filter was removed, row-level security still hid the other company's rows, so nothing leaked. The query check reads the SQL itself, so it noticed that one of my two guards was gone.

## Reflection

**What was hard.** Keeping companies apart in the database, and proving it. A role made the easy way can skip row-level security without any error. Real Neon was also slower than a local database, so some tests hit time limits. And one problem only showed up in a real client: "Next page" in Claude.

**How I got past it.** We made the role in SQL with no `BYPASSRLS`, planted bugs to check that the tests really catch mistakes, and printed the cursor in the tool's text. Then I tried paging in Claude again and it worked.

**What I'll learn next on my own.**

- Idempotency keys, so a repeated request cannot create a second order
- How different clients use a tool's text and its structured output
- Testing against real database speed
- Cleaning up old Neon branches safely

## Acceptance test

Done. My brother Abdullah, not the AI, ran the acceptance test (recorded on 2026-12-05).

What he tried: the same prompts I used (listed under "Testing in Claude and ChatGPT"), in both Claude and ChatGPT. He looked at the order list and created an order. I did not record any issues.
