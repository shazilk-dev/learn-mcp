# Step 21 plan: Stockroom Inventory for Noor Traders

> **Read this first, every session.**
> 1. Read this whole file before doing anything, then work on **one phase at a time**, in order.
> 2. Tick a task `[x]` only when it is **verified** (a command passed, a page loaded, a person confirmed). Never tick on "should work".
> 3. Update this file **after every task**: the tick, the phase status, the session log and the **Next action** line at the bottom.
> 4. End every phase with the files to commit and a commit message that ends in `[skip deploy]`. I (the learner) review, commit, tag and push in GitHub Desktop. Claude never commits, pushes or tags.
> 5. Risky actions (deploy, secrets, remote database writes, deletes, anything public) need my approval each time.

Status key: `not started` · `in progress` · `blocked` · `done`

---

## 1. The client and what is true about it

**Brief.** Noor Traders, a small grocery wholesaler and retailer in Pakistan. Prices in PKR. This brief was **written by AI as a practice client**. It is not a real company and not a real interview.

**Client confirmation (what really happened).** My brother Abdullah played the shop owner. He reviewed the prepared list below and confirmed it. CLIENT.md must say exactly that. It must **not** call this a 30-minute interview, and must **not** present these lines as his own quotes.

Confirmed list:
- Grocery wholesale and retail: owner, 1 manager, 3 staff, about 300 products.
- Paper register, some Excel, orders on WhatsApp. Sales are entered at closing time.
- Cooking oil ran out; one tea brand was over-ordered. Register and shelf often differ.
- Staff list what is needed; manager or owner approves; order goes on WhatsApp.
- Deliveries are sometimes late or short, and a claim was once missed.
- Supplier terms are in chats and memory. Price lists come as Excel or CSV, a few times a month.
- Android phones; Roman Urdu or simple English. Ready-made questions would help.
- Budget Rs 3,000 to 5,000 a month. No paid AI plan today.
- Must work: low stock, many sales in one message, approve an order, record a short delivery, no other shop's data visible.

Not needed (from the brief): company single sign-on, own database, online card checkout, public directory listing.

**Honesty rules.** CLIENT.md holds only what Abdullah said, confirmed or did. Demo feedback and acceptance results are written only after he really tries the app. Nothing in NOTES.md or CLIENT.md may claim a test or result that did not happen.

---

## 2. Decisions

### 2.1 Stack and versions
- Start from a copy of my step 20 code (README prompt 1), then remove everything sales-specific (prompt 3).
- Keep step 20's **exact pinned versions**, proven together by 412 tests: `agents` 0.34.1, `@modelcontextprotocol/server` 2.4.0, `@modelcontextprotocol/ext-apps` 2.0.4, `better-auth` 1.7.29 (+ `@better-auth/mcp`, `oauth-provider`, `cimd`), `zod` 4.6.7, `cf` 1.0.0, `@cloudflare/vite-plugin` 2.0.2, `@cloudflare/vitest-plugin` 1.11.2, TypeScript 7.0.2, Vitest 5.1.2, React 19.3.1, `pg` 8.23.1.
  - Checked 2026-12-13: newer exist (agents 0.36.0, server 2.5.0, better-auth 1.7.30, cf 1.1.0). `agents` 0.36.0 still peers `@modelcontextprotocol/server` 2.4.0. Reason to stay: the capstone grades judgment, not upgrades, and the set is proven.
  - Removed: `stripe` (no billing).
- `compatibilityDate`: the newest date the installed workerd accepts (step 18 found it rejects dates past 2026-12-11).

### 2.2 Tenants and roles
- **Shared tables with row-level security** for every company. No enterprise tier (brief: no own database).
- Two sample companies: **Noor Traders (demo)** and **Karachi Kiryana (demo)**, for the cross-tenant suite.
- The company comes only from the verified token. No tool, resource or prompt takes a company or user id.
- Roles from Better Auth's organization plugin, re-checked against the database on every request:

| Shop role | Better Auth role | Can do |
| --- | --- | --- |
| Staff | `member` | See stock and orders, add to an order, submit an order, record sales, deliveries and stock counts |
| Manager | `admin` | Staff rights, plus approve or reject orders up to the company's approval limit, cancel orders, edit products and suppliers, import price lists |
| Owner | `owner` | Everything, including approving above the limit, company settings and members |

### 2.3 Tables (Neon, 3NF, fresh migrations from 0001)
Money is stored as whole **paisa** (`bigint`), so no rounding errors. Every business table has `org_id`, forced RLS with `USING` and `WITH CHECK` on `current_setting('app.tenant_id', true)`, a connector role without `BYPASSRLS`, and the company in every key.

| Table | Holds |
| --- | --- |
| `company_settings` | approval limit (paisa), time zone `Asia/Karachi`, low-stock safety days |
| `products` | sku, name, category, unit (bag, kg, carton, piece), reorder point, active |
| `suppliers` | name, WhatsApp number (+92, validated), payment days, return window days, return terms text, lead time days, notes |
| `supplier_products` | supplier, product, supplier sku, pack size, current unit cost, preferred (at most one per product, used by `suggest_reorder`) |
| `price_list_imports` | who imported which supplier's list, when, rows applied and rejected |
| `stock_movements` | insert-only rows: product, quantity change, kind (`sale`, `damage`, `own_use`, `receipt`, `count_adjust`, `return_to_supplier`, `opening`), reference, who, when |
| `stock_on_hand` (view) | sum of movements per product |
| `stock_counts`, `stock_count_lines` | a shelf count: expected vs counted per product (register vs shelf) |
| `purchase_orders` | number, supplier, status (`draft`, `submitted`, `approved`, `rejected`, `partially_received`, `received`, `cancelled`), who created, submitted, approved, expected delivery date, workflow instance id. One open draft per supplier per company (unique partial index) |
| `purchase_order_lines` | product, quantity ordered, unit cost (snapshot). Quantity received is **not stored**: it is the sum of `delivery_lines` (3NF, can't disagree) |
| `deliveries`, `delivery_lines` | received, damaged and short quantities per line |
| `reminders` | order, kind (`approval_pending`, `delivery_due`, `delivery_overdue`, `shortage_claim`), due at, resolved at |
| `order_counters` | per-company purchase-order numbers |
| `audit_log` | from step 16: who did what, no arguments or personal data |

**Stock never goes below zero (change 1).** `record_stock_out` locks the products it touches (`SELECT ... FOR NO KEY UPDATE` inside the company's transaction, in product id order), computes on hand, and refuses the **whole call** if any line would go negative, listing each bad line with its current stock. A database trigger (`stock_never_below_zero`, same lock) backs it up. A concurrency test sends two stock-outs for the same product at once and proves the total never goes below zero.

**Order rules in the database (added in Phase 2).** Two more triggers: an order can only move along the allowed status path (draft → submitted → approved → partially received → received, or rejected or cancelled), and an order's lines can change only while it is a draft. Each status carries its facts (an approved order has an approver, a rejected one a reason). So a bug in a tool or the Workflow can't approve an unsubmitted order or change an approved one.

### 2.4 Tools
All tools: Zod 4 `z.object` input and output schemas, correct annotations, structured content plus a short text summary, recoverable errors, role check from `tool-policy`, an audit row.

| Tool | Who | Annotations | Notes |
| --- | --- | --- | --- |
| `show_stock` | all | read-only | filter: all, low, out, slow; supplier. Opens the **stock table** |
| `find_products` | all | read-only | search by name or sku, paginated |
| `get_product` | all | read-only | stock, days of cover, supplier prices, recent movements |
| `get_supplier_terms` | all | read-only | payment and return terms (also the fallback for resources) |
| `suggest_reorder` | all | read-only | fast = days of cover below lead time + safety days; slow = over 60 days of cover, marked "don't reorder". Opens the **reorder form** |
| `list_purchase_orders` | all | read-only | by status, paginated |
| `get_purchase_order` | all | read-only | opens the **purchase-order card** |
| `show_dashboard` | all | read-only | opens the **KPI dashboard** |
| `whats_pending` | all | read-only | approvals waiting, deliveries due or late, open shortage claims (from `reminders`) |
| `add_to_order` | all | write | many items in one call; adds to the supplier's open draft or creates it |
| `update_order_line` | all | write | change or remove (qty 0) a line on a draft |
| `submit_order` | all | write | draft → submitted; starts the workflow |
| `approve_order` | manager, owner | write | confirm first (elicitation, two-call fallback); checks the approval limit; returns a WhatsApp link |
| `reject_order` | manager, owner | write | with a reason |
| `cancel_order` | manager, owner | destructive | confirm first; stops the workflow |
| `record_stock_out` | all | write | **many items in one call** (up to 100): sales at closing time, damage, own use. Never below zero |
| `record_stock_count` | all | write | **many items in one call**; shows register vs shelf differences; confirm first when a difference is large |
| `record_delivery` | all | write | **many items in one call** against an order; records short and damaged quantities; a short delivery creates a shortage claim with the supplier's return deadline |
| `import_price_list` | manager, owner | write | CSV text; `preview` reports failed rows, `apply` writes in one transaction after confirmation |
| `save_product`, `save_supplier` | manager, owner | write | add or edit |
| `list_company_members`, `invite_member`, `remove_member`, `get_company_settings`, `update_company_settings` | owner (list: all) | as in step 20 | kept from step 20 |

Batch tools are **all or nothing**: if one line is wrong (unknown sku, negative result, duplicate), nothing is written and the error lists every bad line, so the model can fix and retry.

### 2.5 Widgets (MCP Apps, React, phone width first, 360 px)
1. **Stock table**: on hand, days of cover, status chips (low, out, slow).
2. **Reorder form**: suggested quantities you can edit, then "Add to order" (calls `add_to_order`).
3. **Purchase-order card**: lines, totals, status timeline, approve and reject buttons only for roles that may use them, the WhatsApp send link after approval.
4. **KPI dashboard**: stock value at cost, items low or out, orders waiting for approval, deliveries due or late, shortages this month, fastest movers.

Labels in simple English. The model answers in Roman Urdu when spoken to in Roman Urdu. Each tool also returns a text summary, so a client without widgets still works.

### 2.6 Extras chosen

| Extra | Client need | Why something simpler isn't enough | Running cost | Fallback |
| --- | --- | --- | --- | --- |
| **Workflows** (step 13) | Manager or owner approves; deliveries are late or short; a claim was once missed | Each order has its own clock and waits on people: approval waiting (reminder after 24 h), delivery due on the supplier's lead time, late after 2 more days, and a shortage claim before the supplier's return window closes. A daily scan would have to rebuild these per-order timers and states in SQL. **Decided 2026-12-13: the approval is applied in the approver's own request** (guard.ts reads their role from the database for that call; `approveOrder` checks the status and the limit under the order's lock), so the WhatsApp link comes back at once. The workflow is only each order's **clock**: it reads the order row after every wait and writes reminders as the service identity `service:order-reminders`; it never acts for a person. Every run carries the tenant envelope (`orgId`, `userId`, `requestId`) and checks it against the order row (company, submitter, run id) before doing anything. The shortage claim is opened by `record_delivery` itself, with the return deadline. Reminders are written to `reminders` and shown by `whats_pending` and the dashboard | About 10 steps per order; the free plan allows 3,000 a day. $0 | Plain tools: `whats_pending`, `list_purchase_orders` |
| **Resources and prompts** (step 3) | Supplier terms live in chats and memory; staff want ready-made questions in Roman Urdu or simple English | Resources give each supplier's terms and the catalog as readable data, private to the company (`cacheScope: "private"`). Prompts give ready-made questions: "Subah ka stock check", "Weekly reorder", "Delivery check", "Closing time sales". A help text alone can't be picked from the client's menu | $0 | ChatGPT does not show prompts: the same data comes from `get_supplier_terms`, `find_products`, and `whats_pending` |

### 2.7 Extras left out (one line each)
- **Company sign-in (SSO):** the brief says not needed; 5 people sign in with their own accounts.
- **Enterprise tier:** the brief says no own database.
- **Search by meaning (pgvector):** supplier terms are short structured fields, not documents.
- **Fast, slightly stale data (KV):** at this size, settings are read inside the same transaction; a cache adds nothing.
- **Know-how (Skills):** the reorder rule is a fixed calculation, better as a tested tool than as instructions.
- **Consistent per-user state (Durable Objects):** a draft order is a business record, so it is a Neon row kept correct by transactions.
- **Background work (Queues):** a price list of a few hundred rows fits in one transaction, with failed rows reported.
- **Tasks:** the month-end stock value of 300 products is one fast query.
- **Events:** client support is still rolling out, and `whats_pending` covers the need.
- **Self-serve billing:** a single client is invoiced monthly; the brief says no card checkout.
- **Directory listing:** the brief says not needed.

### 2.8 Where it runs
- **Cloudflare account 4** (`97d8e19e8ffe556f64b1b7b565484a93`, subdomain `akn-shazil-4`). Checked 2026-12-13: Hyperdrive 6/10 and D1 3/10 used. Step 21 adds 2 of each.
  - Production: Worker `learn-mcp-step-21`, D1 `learn-mcp-step-21-auth`, Hyperdrive `learn-mcp-step-21` (caching off).
  - Staging: Worker `learn-mcp-step-21-staging`, D1 `learn-mcp-step-21-staging-auth`, Hyperdrive `learn-mcp-step-21-staging` (caching off).
  - Modes in `cloudflare.config.ts` (step 18 pattern). No KV, no Queues, no Durable Objects. One Workflow `learn-mcp-step-21-purchase-orders` (and `-staging`).
- **Neon:** a new project `stockroom-inventory` in AWS Singapore, branches `production` (root) and `staging`. Local SQL tests run in a throwaway Postgres container.
- **CI/CD:** `.github/workflows/step-21.yml`: tests and the eval gate on every push; `main` deploys staging, then smoke and the cross-tenant e2e suite; production waits for approval in a GitHub Environment. `[skip deploy]` skips deploys.
- **Never delete** any earlier Worker, D1, Hyperdrive config or Neon branch. Every step's URL must stay live.

### 2.9 Price (corrected in Phase 0, 2026-12-13)
- **Which AI app the client uses (checked 2026-12-13, sources in Phase 0):**
  - **Claude Free works**: custom remote connectors are on Free, Pro, Max, Team and Enterprise; "Free users are limited to one custom connector". Interactive connectors (widgets) are "available for all users", including Claude for Android (side panel and full-screen views not on mobile yet; inline cards to be proven by the phone test). A connector added on the web carries over to the Android app.
  - **ChatGPT needs a paid workspace**: custom MCP servers are "available for ChatGPT Business and Enterprise/Edu customers on ChatGPT web", and "Can I connect custom MCP servers on mobile? No - web only."
  - So Noor Traders (no paid AI plan, Android phones) uses **Claude Free** on each person's own account. ChatGPT stays a tested, supported client for Stockroom customers who already have Business, and the server works there (Abdullah's tests), but it is not the route for this shop.
- **Running cost:** $0 on free plans for one shop. As a product, Stockroom runs all shops on Workers Paid ($5 a month, about Rs 1,380) and Neon Launch ($0.106 per CU-hour, no minimum), about $10 to $15 a month for about 20 shops: about **Rs 300 per shop** at Rs 276.31 per dollar (Xe mid-market, 13 Dec 2026).
- **Price: Rs 3,500 a month** for up to 5 users and 500 products, plus a **Rs 10,000 one-time setup** (loading products and suppliers, training on Claude Android). The AI app costs the shop **Rs 0** on Claude Free. Inside the Rs 3,000 to 5,000 budget.
- **Stated honestly in the proposal:** Claude Free has usage limits and allows only one custom connector per account; if the owner hits the limits, a Claude Pro seat is an optional extra at Anthropic's current price (not included). ChatGPT would need a Business workspace.
- **Value:** one day without cooking oil, or one missed short-delivery claim, costs more than a month's fee.

---

## 3. Phases

### Phase 0: Prep and checks
Status: `done` (2026-12-13)

- [x] Sync the fork with upstream in GitHub Desktop (my fork is 10 commits behind; deadline now 17 Jan 2027). *(me)* Done 2026-12-13: merged upstream/main in GitHub Desktop (one `.gitignore` conflict, kept both sides), pushed; verified 0 behind.
- [x] Update the deadline in my CLAUDE.local.md to 17 Jan 2027. Done 2026-12-13.
- [x] **Change 4:** check, from official help pages, which **Claude** plans (Free, Pro, Team) and which **ChatGPT** plans (Free, Go, Plus, Business) can add a custom remote MCP connector, and whether MCP Apps widgets show on each, on web and on the **Android** apps. Record the sources and dates here.
  - Done 2026-12-13. Claude: support.claude.com articles 11175166 (custom connectors: Free, Pro, Max, Ultra, Team, Enterprise; "Free users are limited to one custom connector"), 13454812 (interactive connectors "available for all users on Claude, Cowork, Claude Desktop, and Claude for iOS/Android"; side panel and full-site views "aren't available on Claude Mobile yet"), 11176164 (connectors added on web are available in the iOS/Android apps). The pages don't say plainly that a custom (non-directory) connector renders widgets on Android: the Phase 8 phone test proves it.
  - ChatGPT: help.openai.com article 12584461 ("Custom MCP server connections and full MCP support are available for ChatGPT Business and Enterprise/Edu customers on ChatGPT web"; FAQ "Can I connect custom MCP servers on mobile? No - web only"). Free, Go, Plus and Pro aren't named.
  - Consequence: the **phone test is Claude on Android**; ChatGPT tests stay on the web (Abdullah).
- [x] Correct the price in 2.9 from that check. Done 2026-12-13.
- [x] Check Cloudflare Workflows limits. Done 2026-12-13 (developers.cloudflare.com/workflows/reference/limits/, dated 2026-12-08, and build/events-and-parameters/):
  - `waitForEvent`: default 24 h, "between 1 second and up to 365 days"; on timeout it **throws**, so wrap it in try/catch to write the reminder and wait again.
  - `step.sleep`: up to 365 days; `sleepUntil` throws if the time is already past (guard for orders approved after their due date).
  - Instance id: up to 100 characters, pattern `^[a-zA-Z0-9_][a-zA-Z0-9-_]*$` (inferred from the footnote), so **no colons**: the tenant helper builds `org-<orgId>-po-<poId>`. A duplicate id throws `instance.already_exists`.
  - Free plan: 1,024 steps per Workflow, 10 ms CPU per step, 100 concurrent instances (waiting ones don't count), state kept 3 days after completion. My design uses about 10 to 20 steps per order.
- [x] Check the PKR to USD rate. Done 2026-12-13: 1 USD = 276.31 PKR (Xe mid-market, 13 Dec 2026 09:04 UTC; SBP page refused automated access).
- [x] **Change 5:** find out how a defence link added after a step's tag reaches the grader. Known so far: SUBMITTING.md section 9 says the grader reviews code **at the `step-NN-done` tag**, and section 10 says put the link in that step's NOTES.md and the latest defence link in the form. My rule: never move a pushed tag; a fix after tagging gets `step-NN-done-v2`. Check whether the README or SUBMITTING.md says the grader reads a `-v2` tag. If nothing says so, I create a question issue in panaversity/learn-mcp (question only, no work, no secrets). Record the answer here.
  - Answered 2026-12-13, no issue needed: SUBMITTING.md section 6 says "If you need to fix something after tagging, commit the fix, add a new tag with a version suffix (for example `step-01-done-v2`) the same way, and push it. **The grader reads the highest version of each step's tag.**" So: add the link to that step's NOTES.md, commit, tag `step-NN-done-v2` (or the next free version), push, and put the latest defence link in the form.
- [x] Read the Learn first lessons (17.5, 20.15, 18.9, 19.7, Lab 20b). *(me)* Done 2026-12-13 (my word).

Done when: every check above has a source and date written here, and section 2.9 holds a corrected price.
My manual steps: sync fork; read lessons; create the issue if needed.
Commit: `step-21-capstone-mcp-app/PLAN.md` · message `step-21: capstone plan and phase 0 checks [skip deploy]`

### Phase 0b: Defence videos for steps 4 to 18 (early, change 5)
Status: `deferred` (my decision, 2026-12-13: I record the defence videos later)

- [ ] For each milestone (steps 4, 8, 10, 15, 18): Claude prepares a short outline (not a script to read): which tool to follow end to end, which tenant-isolation decision, which change I made. *(Claude)*
- [ ] Record each defence, up to 5 minutes, with my voice; upload as unlisted or shared links that open without sign-in. *(me)*
- [ ] Add each link to that step's NOTES.md. *(Claude, on my word)*
- [ ] Commit and tag each step with the next free version (the grader reads the highest version; for example `step-04-done-v2`), including the deferred step 04 sign-in screenshots and the step 08 CI fix. *(me)*
- [ ] Put the latest defence link in the form. *(me)*

Done when: five links open in a private browser window, each step's NOTES.md has its link, and the new tags are pushed.
Commit per step: that step's `NOTES.md` · message `step-NN: add defence video link [skip deploy]`

### Phase 1: Clean base
Status: `done` (2026-12-13)

- [x] Copy step 20 into `step-21-capstone-mcp-app/`: source and config only. Skip README.md, NOTES.md, PNGs, node_modules, .cloudflare, .wrangler, dist, widgets-dist, .dev.vars, .env.*. Do not copy `.env.production`, `.env.stripe` or `.env.embeddings`.
- [x] Rename `step-20` to `step-21` everywhere (Worker, package name, server name, `BETTER_AUTH_URL`, Workflow name).
- [x] Remove the sales-specific code: sales, orders, policies and pgvector, playbook and skills, imports and queues, reports and tasks, events, billing and Stripe, Durable Objects (`UserState`, `CompanyEvents`, `UsageMeter`), KV, legal and upgrade pages, the sales widgets, their tests, scripts and evals. Keep auth, tenant, db, guard, confirm, observe, trace, audit, tool-policy, members, settings, the widget build and the test setup.
- [x] Remove the enterprise router path (shared tier only), keeping the single door in `db.ts`.
- [x] Remove the Durable Object, KV and Queue bindings from `cloudflare.config.ts`; leave resource ids as clear placeholders until Phase 7.
- [x] Fresh `.dev.vars.example` with placeholders; a new `BETTER_AUTH_SECRET` generated into my local `.dev.vars` without printing it.
- [x] `npm install`, `npm run typecheck`, `npm run test:worker`, `npm run check:architecture`, `npm run check:security` all green.

Done when: all five commands pass and `grep -ri "stripe\|sales_report\|pgvector"` in `src/` finds nothing.

Result 2026-12-13: typecheck passes (server and widgets); `test:worker` 116 tests in 10 files pass; `test:sql` has no tests yet (Phase 2); `check:architecture` and `check:security` pass; the grep finds nothing. What changed from the plan, and why:
- **No `tenants` table and no router lookup.** Shared tier only, so `routeFor` sends every company to the shared database with no database read; one less query per call and nothing to misconfigure. The enterprise path would come back in `router.ts`. (Section 2.3 updated.)
- `.dev.vars` got both new secrets (`BETTER_AUTH_SECRET` and `CONFIRM_STATE_SECRET`), generated with Node and never printed.
- The settings still have step 20's fields (currency and the rest). Phase 2 replaces them with the approval limit, time zone and low-stock safety days.
- `evals/` keeps only `tools.json`, the tool contract written by `test/release.test.ts` (6 company tools for now). Phase 6 brings back `run-evals` and the prompts; Phase 7 the e2e tests and the CI workflow.
- `check-security.sh` check 7 now lists only the two secrets step 21's `env.d.ts` has (the Stripe ones are gone). `check-architecture.sh` still has its KV and Durable Object rules (they match nothing now); Phase 6 updates rules and `ARCHITECTURE.md` in their own commit.
- The tests were cut to the company tools: security R1 to R6 (R4 injection now through a member's display name; R7 rate limits went with the Durable Object), the cross-tenant suite on settings, invitations and roles, and a widget test that no tool has a screen yet. Phase 3 adds every inventory tool back into these suites.
My manual steps: none.
Commit: everything in `step-21-capstone-mcp-app/` except PLAN.md changes already committed · message `step-21: clean base from step 20, sales code removed [skip deploy]`

### Phase 2: Data model
Status: `done` (2026-12-13)

- [x] Migrations 0001 to 0006: connector role, tables in 2.3, forced RLS on every business table, `stock_on_hand` view, the not-below-zero check, indexes.
- [x] Seed script: two companies; Noor Traders (demo) with 60 realistic products in PKR (rice, cooking oil, tea, flour, sugar, pulses, spices), 12 suppliers with different terms, six weeks of movements with one fast item running low and one slow tea brand over-stocked; Karachi Kiryana (demo) smaller and different.
- [x] SQL tests in the local Postgres container: RLS isolation for every table, `WITH CHECK` blocks cross-company writes, the connector role cannot bypass RLS, stock cannot go below zero, concurrent stock-outs.

Done when: `npm run test:sql` is green, including the concurrency test.
My manual steps: none (Docker runs locally).

Result 2026-12-13: `npm run test:sql` 106 tests in 5 files pass, in a throwaway Postgres 17 container (`s21-pg`); the stock suite passed 5 runs in a row (the concurrency tests depend on timing). `typecheck`, `test:worker` (116), `check:architecture` and `check:security` stay green. No cloud resource touched.
- **Migrations** (`db/migrations/`): 0001 connector role, 0002 company settings, 0003 catalog, 0004 stock (ledger, trigger, view, counts), 0005 purchasing (counters, orders, lines, deliveries, reminders, price-list imports), 0006 audit log. Every table gets its RLS policy, grants and `REVOKE TRUNCATE` in the same file that creates it. The company is the first column of every primary key and part of every foreign key.
- **Seed** (`db/seed.ts`, `db/seed-data.ts`, `npm run db:seed`): walks the history day by day through the same triggers as the app. Noor Traders: cooking oil 18 tins left (reorder point 30, about 1.5 days) with an approved order that is late; Royal Leaf tea about 450 days of stock; garam masala out and on the open draft; a short rice delivery (8 of 10 bags) with an open shortage claim; a tea order of Rs 153,400 waiting, just above the Rs 150,000 limit; a shelf count that found 3 kg of sugar missing. Karachi Kiryana: 15 products, 3 suppliers, its own PO-0001 and some of the same skus.
- **Tests** (`test/sql/`): `roles` (read from Postgres's catalog: role attributes, exact grants per table, FORCE RLS and one policy with USING and WITH CHECK on every table, company in every key, the view runs as the caller, no SECURITY DEFINER, the app can call no function), `isolation` (read, write, change and link matrix for every table), `stock` (below zero, many-line all or nothing, two real connections), `purchasing` (status path, draft-only lines, one draft per supplier, reminders, money), `seed` (the stories above, and Karachi sees none of Noor's data).

What changed from the plan, and why:
- **Found by the concurrency test: a deadlock.** Two sales started together each took the foreign key's `KEY SHARE` lock on the product, then waited for the other's at `FOR UPDATE`. The trigger now locks with `FOR NO KEY UPDATE`, which still queues two stock-outs but leaves foreign-key checks alone (section 2.3 updated).
- **Found by the role test:** `ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE EXECUTE ... FROM PUBLIC` (copied from step 20) does nothing: a per-schema default can only add rights. 0001 uses the global form now. (Step 20 has the same line; no change there, its tag is pushed.)
- Quantity received is computed from delivery lines, not stored on order lines (3NF). A `preferred` supplier flag was added for `suggest_reorder`. Two order-rule triggers were added (section 2.3).
- Settings now hold the approval limit (stored as paisa, shown in whole rupees), the time zone (checked against the runtime's time zone list) and the low-stock safety days. `get_company_settings` and `update_company_settings` and their tests were changed with them, and `evals/tools.json` updated. Who may change settings (owner only) comes with the role policy in Phase 3.
- Migrations 0001 and 0004 were edited after their first run, which is only allowed because they had run nowhere except my throwaway container. From Phase 7 on they are frozen.
- `TESTING.md` still lists step 20's files; Phase 6 rewrites it.
Commit: `db/`, `scripts/`, `test/sql/`, plus `src/settings.ts`, `src/company-tools.ts`, `test/fake-db.ts`, `test/mcp.test.ts`, `test/query-check.test.ts`, `test/security.test.ts`, `tests/tenancy/worker.test.ts`, `evals/tools.json`, `package.json`, `.dev.vars.example`, `PLAN.md` · message `step-21: inventory schema, row-level security and seed data [skip deploy]`

### Phase 3: Core tools
Status: `done` (2026-12-13)

- [x] Tools in 2.4 with schemas, annotations, role checks, audit rows and recoverable errors.
- [x] Batch tools (`record_stock_out`, `record_stock_count`, `record_delivery`, `add_to_order`) take many items in one call, all or nothing, listing every bad line.
- [x] Confirmations (elicitation form mode, sealed `requestState` bound to company, user, tool, arguments and expiry; two-call fallback) for approve, cancel, large count differences, and applying an import.
- [x] Worker tests per tool, including: staff cannot approve; manager cannot approve above the limit; many sales in one message; stock never below zero; a short delivery creates a shortage claim.
- [x] Cross-tenant suite: every tool, called by Karachi Kiryana with Noor Traders' order numbers and skus, gets "not found" and changes nothing; `tools/list` has no company or user id field.

Done when: typecheck, worker tests, cross-tenant suite, architecture and security checks are green.
My manual steps: none.

Result 2026-12-13: 27 tools (21 inventory + 6 company). `typecheck` passes; `test:worker` 125 tests in 10 files; `test:sql` 135 tests in 6 files (29 new in `test/sql/tools.test.ts`, local Postgres 17 container `s21-pg`); `check:architecture` and `check:security` pass. No cloud resource touched.
- **Shape:** the rules and SQL live in plain modules that take a `query` function (`stock.ts`, `purchasing.ts`, `catalog.ts`, `insights.ts`, plus `inputs.ts`, `money.ts`, `whatsapp.ts`); the tools' contract (names, descriptions, schemas, annotations, text) is in `stock-tools.ts`, `order-tools.ts`, `catalog-tools.ts`. So the SQL tests run the exact functions the tools call, as `app_connector`, through the real `forTenant`.
- **Roles:** three shop roles now. The creator of a company is its `owner` (was `admin` in step 20); `admin` = manager, `member` = staff. `tool-policy.ts` names the lowest role for every tool next to its scope, and `guard.ts` refuses anyone below it with a 403 before the tool's code runs. Owner only: settings, invite, remove (no tool makes or removes an owner). `list_company_members` is now for everyone.
- **Tests:** `test/sql/tools.test.ts` proves every rule on a real database (statuses, all or nothing with every bad line listed, the approval limit, the wa.me link encoding, the shortage claim date, price-list rows, the reorder quantities, the dashboard sums), the cross-tenant suite (Karachi uses Noor's skus, PO numbers and supplier names in every function: "not found", Noor's data unchanged), and two real connections adding to the same supplier's draft at once (one draft). The Worker tests use a small fake shop (`test/fake-shop.ts`) so the query check now runs all 27 tools to their writes and proves every statement filters on the caller's company.

What changed from the plan, and why:
- **Found by the price-list test:** an unquoted `Rs 2,550` splits into two cells; with a `pack_size` column it read as price Rs 2 and a pack of 550. Now a row wider than the header is refused, and so is a price below half or above double the current one ("change it with save_product").
- **Found by the confirmation test:** `approve_order` and `cancel_order` returned the order's `status` next to the confirmation's `status`, so a real approval failed output validation. The order's field is now `order_status` in every order result.
- **Found by the SQL test:** `list_purchase_orders` grouped by `po.id` only (the key is `(org_id, id)`), which Postgres refused.
- `whats_pending` reads the orders themselves (submitted, due, late) plus open shortage claims, not only `reminders`, so it is useful before the Phase 5 Workflow writes any reminder.
- A database rule violation (stock below zero in a race, order changed meanwhile, a duplicate) now becomes a clear "Not saved" message (`ruleProblem` in `db.ts`) instead of "database unavailable". The observability test that faked an outage with a unique-key code now uses a connection-failure code.
- `submit_order` and `cancel_order` mark where Phase 5 starts and stops the Workflow.
Commit: `src/`, `test/`, `tests/`, `evals/tools.json`, `PLAN.md` · message `step-21: core inventory and purchase-order tools [skip deploy]`

### Phase 4: Widgets
Status: `done` (2026-12-13, committed with Phase 5 in f50f50f)

- [x] The four widgets in 2.5, reusing the step 19 library.
- [x] Tool and widget descriptions written so the model picks the right screen from intent (stock question → table, "kya mangwana hai" → reorder form, an order → card, "dukaan kaisi chal rahi hai" → dashboard).
- [x] Widget preview at 360 px and desktop, in light and dark themes. (Claude checked every scenario with screenshots from headless Chrome, including clicks: approve with a wrong and a right confirmation word, add to order, a refused add, a filter chip. My own look is still owed.)
- [x] Widget tests and a payload-size check.

Done when: `npm run build:widgets` and tests pass, and the preview looks right at 360 px (I check it).
My manual steps: look at the preview: `npm run preview:widgets`, then open http://localhost:4173/?widget=stock-table&scenario=normal&w=360 and click through the scenario links (add `&theme=dark`, or drop `&w=360` for desktop).

Result 2026-12-13: `build:widgets` builds 4 pages (468 to 473 KB each, like step 20's); `typecheck` passes; `test:worker` 138 tests in 10 files (widgets 23, was 6); `test:sql` 135; `check:architecture` and `check:security` pass. No cloud resource touched.
- **Screens and tools:** stock table ← `show_stock`; reorder form ← `suggest_reorder`; dashboard ← `show_dashboard`; order card ← every tool that answers with an order (`get_purchase_order`, `update_order_line`, `submit_order`, `approve_order`, `reject_order`, `cancel_order`, `record_delivery`). Linked with `registerAppTool`, which sets the standard `_meta.ui.resourceUri` and the older key, then calls `registerTool`, so the guard still wraps every tool. The server's instructions map intent to the four screens.
- **What each screen does:** the stock table re-calls `show_stock` from its filter chips and "Show more". The reorder form has editable quantities and one "Add N to order" tap (`add_to_order`, skus and quantities only; a ref stops a double tap; an unknown outcome does not unlock, so nothing is added twice); after adding it tells the model with `updateModelContext`. The order card shows Approve and Reject only from the server's `you_can`; approving asks the person to type the PO number (in the chat app's own form if it has one, otherwise in the card, with the sealed token); WhatsApp opens through the standard `openLink`, and only for an `https://wa.me` link. The dashboard shows six figure cards, the fastest sellers and what needs attention.
- **Tests (`test/widgets.test.ts`):** which tool opens which screen (exactly 10), descriptions and instructions name the screens with English and Roman Urdu intent and keep a text answer, resources self-contained and under 600 KB, the same page for every company, every preview sample passes the server's own Zod output schema (the output schemas are now exported), the real tools' answers pass the widgets' checks, 100 stock rows or a 100-line order stay under 40 KB, source rules (no HTML from text, no `<form>`, no company or user id, no `fetch`, links checked before opening, buttons only from `you_can`), and the helpers.

What changed from the plan, and why:
- **Found by looking at the screenshots:** at 360 px the two cooking-oil bars both read "Sunrise Cooking Oi…", so the bar chart now puts each name on its own line above its bar; "Orange = running low" was wrong in dark mode (the colour is yellow there), so low bars get a ⚠ mark instead; product names were grey like column headers; "18 piece" now reads "18 pieces"; the WhatsApp hint showed even when there was no button.
- The order card is opened by seven tools, not only `get_purchase_order`, so approving or recording a delivery in chat also shows the card. Cancel stays a chat action (no button): it is destructive and the plan only asked for approve and reject.
- Unused library pieces from step 20 (progress bar, column chart, month labels) were removed. The security test skips `widgets-generated.ts` (the pages' built browser code contains `fetch` from React and the MCP Apps library; it runs in the host's sandboxed frame, never in the Worker), as `check-security.sh` already did. `evals/tools.json` updated (10 screens, 4 descriptions).
- Still to prove in real clients (Phase 8): whether Claude and ChatGPT pass `toolInfo` (without it, a model-started approval asks the person to type the number in the chat instead of the card), and whether a host shows its own confirmation form for a call that starts inside a widget.
Commit: `widgets/`, `scripts/build-widgets.ts`, `scripts/preview-widgets.ts`, `src/widgets.ts`, `src/stock-tools.ts`, `src/order-tools.ts`, `src/server.ts`, `test/widgets.test.ts`, `test/security.test.ts`, `evals/tools.json`, `PLAN.md` · message `step-21: stock, reorder, order and dashboard widgets [skip deploy]`

### Phase 5: Extras
Status: `done` (2026-12-13, committed f50f50f)

- [x] `PurchaseOrderWorkflow` as the order's clock (2.6, approval in the request): check the envelope against the order row → wait for a decision (24 h, reminder, 3 times, then 27 days quietly) → rejected or cancelled ends it → sleep until the expected day 10:00 in the shop's time zone (skipped when already past) → `delivery_due` → wait 2 days → `delivery_overdue` → keep watching in 2-day windows (about 2 weeks) → received in full or cancelled ends it. Tools wake it with an `order_changed` event (approve, reject, delivery) or stop it (cancel), after their own commit and best effort. Run id `org-<orgId>-po-<poId>` from `poRunId` in tenant.ts, kept on the order row. Files: `src/order-clock.ts` (rules and SQL), `src/order-workflow.ts`, `src/order-runs.ts`.
- [x] Tests (`test/order-clock.test.ts`, 15, real Workflow with introspection): the full path with reminders, a part delivery, a future due day, rejection, an event that the order row doesn't back (ignored), a month with no decision, a Neon failure retried with one reminder, a forged envelope, another company's envelope, a stale run id, bad params. Tools' side: submit starts the run with the envelope keys `orgId, requestId, userId` only; approve, reject and delivery wake it; cancel stops it; a **demoted** manager's approval is refused with nothing saved and no event; a **removed** person gets 401; a broken clock never breaks the tool and logs no details. SQL (`test/sql/clock.test.ts`, 12): run id on the order, clock reads (due time in Asia/Karachi), reminders open-or-refresh with a service audit row, cross-tenant refusals.
- [x] Resources: `stockroom://suppliers/{id}` (list = this company's suppliers) and `stockroom://catalog`, `cacheScope: "private"`, ttl 0; another company's id reads exactly like a missing one. Cross-tenant tests in `tests/tenancy/resources.test.ts`.
- [x] Prompts: `subah-ka-stock-check`, `weekly-reorder`, `delivery-check`, `closing-time-sales` (Roman Urdu titles, simple English inside, answer in my language). The old "no prompts" tenancy test now checks both companies see the same four and no data is read.
- [x] Both extras are still needed (nothing to change in 2.7).

Done when: all tests green, including demotion and removal. ✔ typecheck, 159 Worker tests, 147 SQL tests, check:architecture and check:security green (2026-12-13).

Known limit (for Phase 6 or the handover): no tool closes a shortage claim yet; it stays on `whats_pending` until its deadline passes.
My manual steps: none.
Commit: Phase 4 was not committed before Phase 5 started, and both phases changed `src/order-tools.ts` and `src/server.ts`, so phases 4 and 5 go in **one commit**: everything changed under `step-21-capstone-mcp-app/` · message `step-21: widgets, purchase-order workflow, resources and prompts [skip deploy]`

### Phase 6: Safety and proof
Status: `done` (017e114; eval gate run 2026-12-13: **24 of 25**, gate 22, Haiku `claude-haiku-5-5`, $0.006, results in `evals/results-2026-12-13T16-49-01-557Z-claude-haiku-5-5.md`. The one miss, case 17 (Roman Urdu delivery with 2 damaged tins), opened the order with `get_purchase_order` before `record_delivery`: a sensible look-first, but the scorer judges the first tool, so it counts as a miss. Left as it is, not tuned to pass.)

- [x] `SECURITY.md`: threat model with a test for each risk (token audience, least privilege per role, confirmations, prompt injection in supplier notes, return terms, order notes and CSV cells, CSV formula cells, WhatsApp link built safely, secrets, audit). 16 risks, each with its proof; honest limits (no rate limit since the Durable Object went, two-call word relayed by the model, shortage claims not closed by a tool).
- [x] `ARCHITECTURE.md` and `scripts/check-architecture.sh` updated for the new shape (rules and code never changed in the same commit: they go in their own commit, and no code changed with them).
- [x] Structured logs and traces through `observe.ts`; `OBSERVABILITY.md`; a test that logs hold no arguments, emails or tokens.
- [x] `evals/`: 25 realistic prompts (staff and manager, English and Roman Urdu) with the expected tool and screen; `evals/tools.json` contract; `npm run evals:gate` (Haiku, tool choice only; API budget left about $0.53). Gate run 2026-12-13: 24 of 25 (spent $0.006; all runs $0.400 of $0.90).
- [x] `TESTING.md` lists every test command.

Done when: every check is green and the eval gate passes its threshold locally.
My manual steps: add `ANTHROPIC_API_KEY=<my key>` to `step-21-capstone-mcp-app/.dev.vars` (copy it from step 20's `.dev.vars` in my own editor; never paste it in chat), then tell Claude to run the gate.

Result so far 2026-12-13: `typecheck` passes; `test:worker` 173 tests in 13 files (was 159); `test:sql` 147 in 7 files; `check:security` and `check:architecture` pass. No cloud resource touched. The first `evals:gate` try stopped at once with "Could not resolve authentication method" (no key in this step's `.dev.vars`), so nothing was spent.
- **New tests:** `test/security.test.ts` R4 "an order note with an injection…" (shown as data with the notice; cancelling still asks) and "a price list with a formula cell and an instruction in a cell…" (both rows refused with their row numbers, notice added, apply still asks, nothing written); `test/observability.test.ts` "inventory calls log the same one line" (a two-line sale and a short delivery with a note: both `ok`, exactly the eight fields, no sku, product or supplier name, note or WhatsApp link); `test/evals-score.test.ts` (11: 25 prompts from staff, managers and the owner, 9 in Roman Urdu, only real tools, every expected screen is the one its tool opens, the must-work items covered, live prompts read-only, and the scorer).
- **Evals:** `evals/cases.ts` uses the seed's real skus, PO style and supplier names, so Phase 8 can run the same prompts live. `scripts/run-evals.ts` comes from step 20 (dashboard set removed; the report adds who and language columns). `evals/spend.json` is step 20's ledger copied, so the $0.90 cap counts everything spent since step 17 ($0.394 so far). Gate: at least **22 of 25** (88 percent), set before any run.
- **Architecture:** rule 2 now forbids KV, Durable Objects and Queues (code and config) and covers the `org-` run ids; new rule 9 (SQL only in store modules), rule 10 (one door to the order clocks; the clock never imports the tools' store modules), rule 11 (only `whatsapp.ts` builds a wa.me link). Each new rule was proved by planting a violation in a throwaway file: all seven planted lines failed, then the file was deleted.
- **Found while writing OBSERVABILITY.md:** a missing token, or a removed person, gets its 401 before any log line is written (no company is known yet), so those show only in Metrics. Written down as it is; not changed.

Commits (two, because a rule and its code never share a commit):
1. `step-21-capstone-mcp-app/` files `SECURITY.md`, `OBSERVABILITY.md`, `TESTING.md`, `PLAN.md`, `package.json`, `evals/cases.ts`, `evals/score.ts`, `evals/spend.json`, `scripts/run-evals.ts`, `test/security.test.ts`, `test/observability.test.ts`, `test/evals-score.test.ts` (plus the `evals/results-*.md` file once the gate has run) · message `step-21: threat model, observability and evals [skip deploy]`
2. `step-21-capstone-mcp-app/ARCHITECTURE.md`, `step-21-capstone-mcp-app/scripts/check-architecture.sh` · message `step-21: architecture rules for the inventory shape [skip deploy]`

### Phase 7: Deploy and release (needs my approval)
Status: `done` (2026-12-14: staging and production live, rollback practised, both companies set up and checked by a person in each client)

- [x] **Release checklist with rollback (change 2):** `RELEASE.md` with the steps before a release (tests, eval gate, migrations on staging first, smoke, cross-tenant suite on staging), the release (staging → approval → production), checks after (smoke, `/health` version, one tool call), and **rollback**: `cf workers versions list`, then `cf workers deployments create` with the old version id at 100 percent (by hand or the `step-21 rollback` workflow), plus the database rule (migrations only add, so the old version still runs).
- [x] Local preparation (Claude, no cloud): `cloudflare.config.ts` in two modes (placeholder ids until the resources exist); `deploy:staging`, `build:ci`, `build:ci:staging`, `db:migrate:staging`, `db:seed:staging`, `test:e2e` scripts; the end-to-end suite back (`test/e2e/`, 8 tests: the real Worker on a real Postgres as `app_connector`); `.github/workflows/step-21.yml` and `step-21-rollback.yml`.
- [x] Neon project `stockroom-inventory` with branches `production` and `staging`; owner connection strings in git-ignored files only. *(me, step by step)* Done 2026-12-13 (`.env.staging`, `.env.production`).
- [x] Neon migrations on staging, then production, and the `app_connector` password set on each branch. *(Claude runs the migrations with my approval; I set the passwords)* Staging migrated 2026-12-13 (6 migrations, endpoint `ep-steep-flower-bi279c6i`, a re-run applies nothing) and seeded with both demo shops (60 and 15 products, ANALYZE run). Production migrated 2026-12-13 after my explicit approval (endpoint `ep-proud-dream-bifinit1`, a different endpoint from staging). Staging `app_connector` password set by me.
- [x] Two Hyperdrive configs (caching off): I run `scripts/new-hyperdrive.ps1` in my own terminal. *(me)* Staging done 2026-12-13: `learn-mcp-step-21-staging` (`1a9d4814c6f94df2a79ed6215aacdcd4`), checked read-only: caching disabled, user `app_connector`, staging endpoint. Production done 2026-12-13: `learn-mcp-step-21` (`5f96ec4fdf81436ab94d22876d5ec2a8`), checked: caching disabled, `app_connector`, production endpoint. `cf deploy --prebuilt --mode staging --dry-run` passes (1.2 MB gzipped).
- [x] D1 databases created and auth migrations applied (`--local` first, then remote). *(Claude, with my approval)* Created 2026-12-13 in APAC: `learn-mcp-step-21-staging-auth` (`b94dd348-…`) and `learn-mcp-step-21-auth` (`aee2ea13-…`), ids in `cloudflare.config.ts`. Migration `0001_better_auth.sql` applied locally and to both remote databases.
- [x] Secrets per Worker (`BETTER_AUTH_SECRET`, `CONFIRM_STATE_SECRET`) (both Workers): Claude writes `cf workers secrets update`; I run them. *(me)*
- [x] GitHub Environments `step-21-staging` and `step-21-production`, secrets and token checked for account 4. *(me)*
- [x] Deploy staging, smoke test, cross-tenant suite on staging; then production after approval. *(with my approval)* Staging deployed 2026-12-13 with my approval: version `4fa07e00-7eae-43ea-8c5d-4cc310c73a75`, https://learn-mcp-step-21-staging.akn-shazil-4.workers.dev, `/health` says staging and that version. Sign-in URLs not called until the secrets are set (lesson from step 11). Staging secrets set by me (version `71540250-ba71-453d-9c63-50e571540df4`); smoke test 7/7 PASS after a 16-minute wait. GitHub Environments `step-21-staging`, `step-21-production` (me as required reviewer, `main` only), CI token `learn-mcp-step-21-ci` (Workers Scripts, D1, Hyperdrive Edit, account 4) and `ANTHROPIC_API_KEY` set by me 2026-12-13. **Cross-tenant suite on staging Neon: 147/147 passed** (19 min from Pakistan to Singapore); afterwards staging held exactly the two demo shops (60 and 15 products, 2,906 movements, as seeded), so the tests left nothing behind.
- [x] Practise one rollback on staging with RELEASE.md and record it. Done 2026-12-14 with my approval (copy into NOTES.md when it is written):
  1. Live before: `71540250-ba71-453d-9c63-50e571540df4` (the version with both secrets).
  2. `cf deploy --prebuilt --mode staging --message "rollback practice"` gave `d728c679-0653-4bf5-9476-02c39952872c`; `/health` showed it.
  3. `npm run versions -- --worker learn-mcp-step-21-staging` listed 4 versions, newest `d728c679`.
  4. `cf workers deployments create --mode staging --worker learn-mcp-step-21-staging --strategy percentage --versions '[{"version_id":"71540250-…","percentage":100}]'` made deployment `c7135396-0792-4176-8f34-46012f639197`.
  5. `npm run smoke -- --url …staging… --env staging --version 71540250-…`: 7/7 PASS, live version `71540250`. Staging stays on it (same code).
- Production deployed 2026-12-14 with my approval: version `0adf47e2-f486-473e-80f0-62960a272592`, https://learn-mcp-step-21.akn-shazil-4.workers.dev, `/health` says production; bindings `learn-mcp-step-21-auth`, Hyperdrive `5f96ec4f…`, Workflow `learn-mcp-step-21-purchase-orders`. Production secrets set by me (version `829bbfc9-94a5-4457-a535-7537bf8498a4`); **production smoke 7/7 PASS** 2026-12-14. Old step URLs checked the same day: steps 4 to 20 and step 18 staging answer 401, steps 1 to 3 (no sign-in) answer 406 to a bare POST, so all are up.
- Seeded production 2026-12-14 with my approval: Noor Traders (demo) under my company `dCWZBPkm4a9pKMWGgqK6sfA5VAd2d8v3` (60 products, 12 suppliers, 2,593 movements, 4 orders, ANALYZE run), on endpoint `ep-proud-dream-bifinit1`.
- **Bug found at my sign-up:** I typed my name, but my account and company were named after my email. The sign-up script read `name.value`, and a bare `name` in a browser is `window.name` (a built-in string), not the input, so it was always empty and fell back to the email. Carried from earlier steps. Fixed in `src/pages.ts` (read by id); the pages also still said "Stockroom sales" and the consent screen described the step 20 sales app's rights, now rewritten to this app's real rights and exactly which actions confirm (approve, cancel, price-list import, settings, removing a person). New `test/pages.test.ts` (6 tests) fails on the old page and passes on the new. Worker tests 179. Deployed 2026-12-14 with my approval: staging `71d776a3-12d5-4924-99e6-45720e78c027`, production `299c8b24-56ed-4be4-9e1e-cd88dc314761`, smoke PASS on both, and the live `/sign-in` and `/consent` pages checked. My account corrected in the production D1 with my approval (two UPDATEs by id, 1 row each): company `Noor Traders`, owner `Shazil Khan`.
- **First real chat on production, run by me in claude.ai, 2026-12-14:** after reconnecting, "Which items are running low?" opened the stock table with Noor Traders' products, and asking about my company answered Noor Traders.
- Staff account 2026-12-14: I invited a second email as staff from claude.ai and accepted the link in a private window. Production D1 (read-only check): `Bilal` is `member` (staff) of Noor Traders, invitation `accepted`; the name fix works (name typed, not the email). Sign-up also gave Bilal his own personal company (the designed rule), so when connecting as Bilal I must pick **Noor Traders** on the "Choose a company" page.
- Abdullah signed up on production from ChatGPT 2026-12-14 (name box left empty, so the email was used, as designed). With my approval: Karachi Kiryana (demo) seeded under his company `J8mMKStWmGOLZJmNFa48NEztNUwttDT9` (15 products, 3 suppliers, 313 movements, 2 orders, ANALYZE), and the company renamed `Karachi Kiryana`, owner `Abdullah` (1 row each).
- **Abdullah's first ChatGPT chat on production, run by Abdullah, 2026-12-14:** after reconnecting, ChatGPT showed his company as Karachi Kiryana and the low-stock answer listed only Karachi Kiryana's items.
- [x] Sign up both companies, seed data, roles set: I am the owner of Noor Traders (demo); a second account as staff; Abdullah owns Karachi Kiryana (demo) for ChatGPT.

Done when: both `/mcp` URLs answer 401 without a token, smoke passes on both, the rollback practice is recorded, and the old step URLs still answer.
My manual steps: Neon project and branches, `app_connector` passwords, Hyperdrive commands, secrets, GitHub environments, approvals (detailed list in the session reply of 2026-12-13).

Result so far 2026-12-13: `typecheck` passes; `test:worker` 173; `test:sql` 147; `test:e2e` 8 (new); checks green. Read-only check of account 4: D1 3/10, Hyperdrive 6/10 (as in 2.8). No resource created.
- **Found by the end-to-end tests: a 6-second stock query.** Right after a bulk seed, Postgres's statistics still said the tables were nearly empty, so the planner worked out the `stock_on_hand` view once per product (60 × 2,594 movements): 6.1 s, past the Worker's 3 s limit. `show_stock`, `get_product`, `suggest_reorder` and the dashboard all use that query. After `ANALYZE`: 9.5 ms. It failed 8 runs in 10 before the fix and 0 in 13 after. The seed script now runs `ANALYZE` after loading (the production seed in this phase is exactly that case), and so does the e2e seed helper. Autovacuum would have fixed it later, but the first calls after setup would have timed out.
- **Found while porting the e2e suite:** the `tests/tenancy` helpers send calls through the recording fake, so the e2e file has its own call path to the real Worker (as step 20's had).
- A delivery where received + short covers the whole order makes it `received` (the shortage claim stays open). That's the designed rule (the SQL tests say so); my first e2e expectation was wrong, not the code.
- Both environments are in account 4 (plan 2.8), so the rollback workflow takes the environment as an input.

Commit (after the cloud steps, with the real ids): `step-21-capstone-mcp-app/cloudflare.config.ts`, `RELEASE.md`, `package.json`, `scripts/seed.ts`, `scripts/smoke.ts`, `scripts/new-hyperdrive.ps1`, `test/e2e/`, `vitest.e2e.config.ts`, `PLAN.md`, and `src/pages.ts`, `test/pages.test.ts`, `evals/results-2026-12-13T16-49-01-557Z-claude-haiku-5-5.md`, `evals/spend.json`, `.github/workflows/step-21.yml`, `.github/workflows/step-21-rollback.yml` · message `step-21: staging and production with release checklist [skip deploy]`

### Phase 8: Client tests and evaluation
Status: `in progress` (2026-12-16: tests run in Claude and ChatGPT, results in NOTES.md; waiting for two screenshot retakes; phone test not run)

- [x] `TEST-PLAN.md`: chats that cover every tool and the five must-work items.
- [x] **Claude** (me, claude.ai and Claude Desktop): at least **3 different screens** chosen from intent → `claude.png` (+ `claude-2.png` …). Done 2026-12-16: stock table, reorder form, order card, dashboard. `claude.png` retaken 2026-12-16 after the draft fix: it shows "in a draft, not sent".
- [x] **ChatGPT** (Abdullah): at least **3 different screens** → `chatgpt.png` (+ `chatgpt-2.png` …). Done 2026-12-16: stock table, order card with Approve and Reject, dashboard. In `chatgpt-3.png` ChatGPT's text calls the shop "Shazil Traders" (the server sends no company name; cause not found): I decided on 2026-12-16 to leave it, because the data on the screen is Karachi Kiryana's and NOTES.md says so.
- [ ] **NOT RUN 2026-12-16 (no Claude app on my phone and no space to install it; recorded as not run in NOTES.md).** **Phone test (change 3):** one real test in the **Claude Android app** (ChatGPT can't use custom MCP servers on mobile), with a screenshot `phone.png`. If widgets don't show inline there, record that honestly and show the text fallback working.
- [x] Run the 25 eval prompts in claude.ai, Claude Desktop and ChatGPT; record expected vs actual tool and screen per prompt per client in NOTES.md. Done 2026-12-16 by me (Claude) and Abdullah (ChatGPT): all passed by my report. The Result columns of TEST-PLAN.md were not filled in, so NOTES.md records each section's result and points to the automated per-prompt eval (25 of 25).
- [ ] Fix every real bug found, redeploy, retake affected screenshots. Fixed and deployed: draft counted as "on order" (prod ab12e4e3), order means stock (prod 5d2f64e5). Nothing open except the phone test.
- [ ] Crop out emails and anything private.

Done when: screenshots show 3+ different screens in each of Claude and ChatGPT plus one phone shot, and the eval table is complete with who ran each client.
My manual steps: run the tests (me: Claude; Abdullah: ChatGPT); take screenshots.
Commit: `TEST-PLAN.md`, PNGs, any fixes · message `step-21: client tests, evals and screenshots [skip deploy]`

### Phase 9: Validate with the client (Abdullah playing the owner)
Status: `done` (2026-12-16: CLIENT.md complete; demo and five acceptance tests run by Maryam, test 2 passed on its second run; waiting for my commit)

- [x] `CLIENT.md` discovery section: the confirmed list in section 1, introduced with exactly: "My brother Abdullah played the shop owner. He reviewed this prepared list and confirmed it." No interview length, no quotes. Done 2026-12-16.
- [x] One-page proposal: scope, out of scope (from 2.7), price with the costs behind it (from the corrected 2.9). Done 2026-12-16 (sections 2 and 3 of CLIENT.md). Cost per shop recomputed: $10 to $15 for about 20 shops is Rs 140 to Rs 210, so CLIENT.md says "I plan with Rs 300 per shop to leave room" (2.9 said "about Rs 300").
- [x] **Decided 2026-12-16 (changed the same day):** my sister **Maryam** (not Abdullah) runs the demo and the five tests as a **manager of Noor Traders (demo)**. Abdullah's role stays: he confirmed the client list and ran ChatGPT. CLIENT.md says both truthfully. *(me)* invite her email from claude.ai (`invite_member`, owner only; asks me to type the word; her email is not written in any file), she accepts the link, adds the connector herself on a free Claude account and picks Noor Traders on "Choose a company". Before the demo I tell her only the shop, her role and the five must-work items. Nobody can be made a second owner by a tool, so approvals above Rs 150,000 stay mine; the tests stay below it.
- [x] Five acceptance tests, from the must-work list he confirmed: (1) see low stock, (2) record many sales in one message, (3) approve an order, (4) record a short delivery, (5) no other shop's data visible.
- [x] Live demo with Maryam (16 December, laptop); only what she typed is written down.
- [x] Maryam ran the acceptance tests herself; each marked with the date; test 2 failed in part, was fixed and re-run.

Done when: CLIENT.md has discovery, proposal, price, demo notes and five results from real runs.
My manual steps: run the demo with Abdullah and note his reactions.
Commit: `CLIENT.md` · message `step-21: client discovery, proposal and acceptance results [skip deploy]`

### Phase 10: Handover and submission
Status: `in progress` (2026-12-16: NOTES.md handover written; waiting for my demo video, defence video, required reading, commit and tag)

- [x] `NOTES.md`: live production `/mcp` URL on the first line; a line that the brief was simulated by AI and who played the client; what I built and how to run it; Mermaid architecture diagram (Worker, D1, Neon via Hyperdrive, Workflow, tenant boundary, sign-in, fallbacks); extras and the left-out lines; client support status and fallbacks; eval results; setup steps for a new client; known limits; three-minute demo script; price with reasoning; session log with who ran what.
- [ ] Required reading: I read "Sell the work, not the software" and the three pages after it, and tell Claude which service I'd sell first, to whom and at what price per result; Claude writes the paragraph. *(me)*
- [ ] Demo video, up to 3 minutes; link in NOTES.md. *(me)*
- [ ] Capstone defence, up to 10 minutes (it works, one tool end to end, one tenant-isolation decision, one change I made); link in NOTES.md. *(me)*
- [x] Reflection: three lines at the end of NOTES.md.
- [ ] Practice questions answered without AI. *(me)*
- [ ] Final run of the submission checklist and a grade out of 20 with evidence.
- [ ] Tag `step-21-done` and push; update the form with step 21 and its URL. *(me)*

Done when: every submission checklist item in the README is met and pushed.
Commit: `NOTES.md` and anything left · message `step-21: notes, demo and handover [skip deploy]` · tag `step-21-done`

---

## 4. Human tasks

| Task | Who | Phase |
| --- | --- | --- |
| Confirm the client list | Abdullah | done 2026-12-13 |
| Defence videos for steps 4, 8, 10, 15, 18 | me | 0b (early) |
| Neon project, Hyperdrive commands, secrets, GitHub environments, approvals | me | 7 |
| Claude tests (claude.ai + Desktop) and screenshots | me | 8 |
| ChatGPT tests and screenshots | Abdullah | 8 |
| Phone test on Android | me or Abdullah | 8 |
| Demo and acceptance tests | Abdullah (as owner), me | 9 |
| Demo video (3 min) | me | 10 |
| Required reading and the service choice | me | 10 |
| Capstone defence video (10 min) | me | 10 |
| Practice questions without AI | me | 10 |
| Commits, tags, form | me | every phase |

---

## 5. Grading map (20 points)

| Points | Criterion | Phases |
| --- | --- | --- |
| 2 | Works in Claude (`claude.png`, 3+ screens) | 8 |
| 2 | Works in ChatGPT (`chatgpt.png`, 3+ screens) and support status with fallbacks | 8, 10 |
| 2 | Builds what the step asks (What you will build + checklist) | 1–10 |
| 1 | Design and code quality | 3, 4 |
| 2 | Security and tenant isolation (no secrets, validation, scoping, cross-tenant suite) | 2, 3, 5, 6 |
| 1 | NOTES.md with reflection | 10 |
| 3 | Every Core row | see below |
| 2 | Extras justified and simple | 5, 10 (2.6, 2.7) |
| 2 | Evaluation results | 6, 8 |
| 1 | CLIENT.md with acceptance tests | 9 |
| 1 | Architecture and handover notes | 10 |
| 1 | Demo video | 10 |
| pass/fail | Capstone defence | 10 |
| required | Required-reading paragraph | 10 |
| auto-fail guards | No leak, no committed secret, URL reachable, own code | 6, 7, every phase |

Core rows: remote server and tools (3) · sign-in, many companies (1, 2, 7) · tenant isolation everywhere (2, 3, 5, 6) · business data in 3NF (2) · screens in the chat (4) · safe against attack (6) · proven and observable (6, 8) · production with release checklist and rollback (7) · a price (0, 9, 10).

---

## 6. Risks

| Risk | What I do about it |
| --- | --- |
| Claude Free allows only one custom connector and has usage limits; ChatGPT needs Business | Checked in Phase 0: the shop uses Claude Free; proposal states the limits and the optional paid seat |
| Widgets may not show in the Android apps | Phase 0 check; text summaries make every tool work without widgets; phone test in Phase 8 |
| Installed workerd rejects a new `compatibilityDate` | Use the newest accepted date, as in step 18 |
| About 20 tools confuse tool choice | Evals in Phase 6 and 8; merge or trim tools if choice fails |
| Workflow limits (wait timeout, instance id) differ from my design | Phase 0 check before Phase 5 |
| Free daily caps (100k requests, 3,000 Workflow steps, 100k Hyperdrive queries) | Small usage; noted in NOTES.md as a limit; Workers Paid in the price |
| API eval budget (about $0.53 left) | CI gate is tool choice only, on Haiku |
| A defence link after a tag may not reach the grader | Phase 0 check; `-v2` tags; latest link in the form |
| Deleting an old resource kills a graded step | Never delete; check all live URLs before submitting |
| Scope creep | Build only what is in this plan; changes go in the session log first |
| Private data in screenshots | Crop emails and other chats before committing |

---

## 7. Assumptions
- Sales are entered once a day at closing time (confirmed), as a batch, not through a till.
- Stock is counted in whole units of each product's unit; loose goods (sugar, daal) in whole kg.
- Demo supplier WhatsApp numbers are placeholders (`+92300000xxxx`); real numbers are loaded at setup.
- No push notifications: WhatsApp's business API costs money, so orders go out through a wa.me link that a person taps.
- Widget labels in simple English; conversation in Roman Urdu or English.
- Setup fee Rs 10,000 (my assumption). Rs 276.31 to the dollar (checked 2026-12-13).
- Abdullah plays the owner of Noor Traders (demo) for Phase 9 and owns Karachi Kiryana (demo) for the ChatGPT tests.

---

## 8. Session log
- **2026-12-13** Planning only. Read memory, step 21 README, AGENTS.md, SUBMITTING.md 9 and 10, step 20 code. Checked library versions, Cloudflare and Neon free limits, account 4 usage (Hyperdrive 6/10, D1 3/10). Plan approved with changes 1 to 5; Abdullah confirmed the client list. PLAN.md saved. No code, no cloud resources.
- **2026-12-13** Fork synced with upstream (merge commit 39f5d61, `.gitignore` conflict resolved keeping both), pushed, 0 behind. CLAUDE.local.md deadline updated. Phase 0 checks started.
- **2026-12-13** Phase 0 checks done: Claude Free works (1 custom connector, widgets incl. Android); ChatGPT custom MCP only on Business/Enterprise/Edu, web only; price corrected (Rs 3,500 + Rs 10,000 setup, AI app Rs 0 on Claude Free); Workflow limits recorded (no colons in instance ids, waitForEvent throws on timeout); 276.31 PKR/USD; grader reads the highest tag version. Left in Phase 0: reading the Learn first lessons (me).

- **2026-12-13** I read the Learn first lessons (Phase 0 done). Defence videos deferred (Phase 0b). Phase 1 done: step 20 copied, renamed, sales/billing/KV/DO/Queue code removed, shared tier only, tests adapted; typecheck, 116 worker tests, check:architecture and check:security green. No cloud resources touched.
- **2026-12-13** Phase 1 committed (1c00c18). Phase 2 done: 6 migrations, seed for both demo companies, 106 SQL tests green in a local Postgres 17 container. The concurrency test found a deadlock (fixed with `FOR NO KEY UPDATE`); the role test found the per-schema default-privileges revoke did nothing (fixed with the global form). Settings fields replaced (approval limit, time zone, safety days). No cloud resources touched.
- **2026-12-13** Phase 2 committed (fd2dc67). Phase 3 done: 21 inventory tools in store modules plus tool files; three shop roles (owner/manager/staff) enforced from tool-policy in guard.ts; 125 Worker tests, 135 SQL tests (29 new tool tests incl. cross-tenant and a two-connection draft race), architecture and security checks green. Tests found 3 bugs (price list "Rs 2,550" split, order status vs confirmation status clash, GROUP BY on a composite key), all fixed. No cloud resources touched.
- **2026-12-13** Phase 3 committed (2bb3c1f). Phase 4 built: four widgets (stock table, reorder form, order card, dashboard) on 10 tools; 138 Worker tests (23 widget tests), 135 SQL tests, checks green. Screenshots at 360 px and desktop, light and dark, with clicks, found 5 display problems, all fixed. Waiting for my own look at the preview. No cloud resources touched.
- **2026-12-13** Phase 5 built (Phase 4 still uncommitted, so one commit for both). Decided: approval stays in the approver's request; the Workflow is each order's clock and writes reminders as `service:order-reminders`. Added the clock, the run helper, two resources and four prompts. 159 Worker tests (15 clock, 6 resource), 147 SQL tests (12 new), checks green. No cloud resources touched.

- **2026-12-13** Phases 4 and 5 committed together (f50f50f). Phase 6 built: SECURITY.md (16 risks with proofs), OBSERVABILITY.md, TESTING.md, 25-prompt eval set with scorer tests, two new injection tests (order note, CSV cells) and an inventory log test; architecture rules 2 and 9 to 11 rewritten and proved with planted violations. 173 Worker tests, 147 SQL tests, checks green. Eval gate not run yet: no API key in step 21's `.dev.vars`. No cloud resources touched.

- **2026-12-13** Phase 6 committed (017e114, one commit; eval gate still waits for my key). Phase 7 local part: two-mode config, RELEASE.md, CI and rollback workflows, e2e suite (8). The e2e tests found a 6 s stock query after a bulk seed (stale planner statistics); the seed now runs ANALYZE (9.5 ms). Account 4 checked read-only: D1 3/10, Hyperdrive 6/10. No cloud resources created.
- **2026-12-14** Phase 8 started: production smoke test passed (version 299c8b24); TEST-PLAN.md written. The eval prompts name PO-0009 to PO-0016, which the live demo data does not have, so the client runs use real numbers (PO-0001 to PO-0004 and the ones the chats create) and quantities that fit the seeded stock. No client tests run yet.
- **2026-12-14** First real client finding (Phase 8, me, one client): the bare chat "What should we order..?" was answered as a dinner question (the model offered the stock reorder as an option but did not call `suggest_reorder`). The tool and server instructions already said "what should I order". Fix written locally, NOT deployed yet: instructions and the `suggest_reorder` description now say that in this app an order is always a purchase order, never food. `evals/tools.json` updated; typecheck, 179 Worker tests, both checks green; eval gate 23 of 25 (misses: 16, 17, where the model looks at the order first, as before). Needs a deploy approval and a re-test by me.
- **2026-12-15** With my approval: the "what should we order" fix was deployed to staging (37191dbb, smoke passed) and production (5d2f64e5, smoke passed; rollback target 299c8b24). Re-test by me still to do.
- **2026-12-15** Bug found in my own claude.ai run (reorder answers): `suggest_reorder` and `show_stock` counted DRAFT orders as "on order", so the answer said the low items were already ordered when they were only in drafts nobody had sent (PO-0005, PO-0007 to PO-0010). Fixed locally: `on_order` now means sent orders only, new `in_draft` means drafts, the suggested quantity still counts both (adding never doubles a draft line), and the wording, the stock table and the reorder form say "in a draft, not sent". Also: the bare chat "What should we order..?" is still read as food (ambiguous without shop context); "What should we order for the shop's stock?" works. Typecheck, 179 Worker tests, 147 SQL tests (one strengthened), checks green. Not deployed yet.
- **2026-12-15** With my approval: the draft-versus-ordered fix deployed to staging (55a2e00c) and production (ab12e4e3), smoke passed on both. Rollback target 5d2f64e5. Re-test by me still to do.
- **2026-12-16** Phase 8 results in. I ran claude.ai and Claude Desktop, Abdullah ran ChatGPT: all passed by my report, apart from the two food answers (known limit) and the draft bug (fixed). Phone test not run. Read all 7 screenshots: `claude.png` predates the draft fix and shows a draft as "on order"; `chatgpt-3.png` has ChatGPT calling Karachi Kiryana "Shazil Traders" (a read-only look at the company names in D1 was blocked by the auto-mode check and was not retried). NOTES.md written for Phase 8 only.

- **2026-12-16** Phase 9 started. CLIENT.md written: discovery (confirmed list, exact intro sentence), proposal (scope, out of scope, which AI app), price with costs. Sections 4 (demo) and 5 (five acceptance tests, each with "Not run yet") are empty on purpose: they are filled only from what Abdullah really does. I chose that he tests as manager of Noor Traders (demo). No code and no cloud resource touched.

- **2026-12-16** Maryam's first partial run (claude.ai, manager of Noor Traders): stock list shown (1 out, 4 low), PO-0011, PO-0012, PO-0013 drafts created, PO-0013 submitted. NOT done: approve, short delivery, many sales in one message, other-shop question. Some of her messages were my own wording copied from my step list or TEST-PLAN, so they are not "her words"; CLIENT.md must say so. Her own feedback: she asked for "today's sale" (the app has none; dashboard shows 4-week fast sellers); tea unit is "piece", she said cartons. CLIENT.md sections 4 and 5 not filled yet; wait for her second run. Production now holds PO-0011 to PO-0013 (PO-0013 waiting for approval).

- **2026-12-16** Maryam's second run (claude.ai, manager of Noor Traders), read by Claude: test 1 ok (reorder + out-of-stock answers), test 2 half (sales went in two calls because she typed `RICE-25`, not a sku; the model itself left out the 400-bag line, so the server's refusal was not seen there), test 3 NOT done by her (I had already approved PO-0013 earlier, so "approve" answered "already approved"), test 4 ok (3 of 5 packets, claim to 26 Dec), test 5 ok (`TEA-KK-475` not found; she misspelled the supplier). **Bug found: PO-0014 was submitted with 56 piece, not 28.** `add_to_order` adds on top of a line already on the draft (by design), so the model's add plus the form's add (or a second add) doubled it; the root cause is a guess, production could not be read. Fix, local only, NOT deployed: `add_to_order` now returns `on_draft` (what the draft holds after the add) and its text says "it was already on the draft: the draft now has N" and tells the model to check or use `update_order_line`; descriptions of `add_to_order` and `suggest_reorder`, the server instructions and the reorder form's message to the model now say not to add the form's items again. Typecheck, 179 Worker tests, both checks green; SQL test (`on_draft` 10 then 15) written but NOT run: Docker Desktop is not running. Also noted: `whats_pending` code does list submitted orders under waiting_for_approval, so PO-0014's absence in her answer is unexplained (to check from my own chat).

- **2026-12-16** `test:sql` 147/147 green after the double-add fix (Docker Desktop started, container s21-pg restarted). Maryam's third run, by my report (I saw only the submit and sales part of the chat): PO-0012 submitted; sales `RICE-BAS-25 1, SUGAR-KG 2, DAAL-MAS-KG 1` saved together in one message (stock 16, 440, 115 left); she approved with the typed confirmation in the card's box. Not yet seen by me: the approve part of the chat, the PO-0014 rejection, the WhatsApp button. Deploy of the fix waits for my approval.

- **2026-12-16** With my approval: the double-add fix deployed to staging (`a9a38ad3-15e1-4258-8bfa-be732c9d8b6c`, smoke 7/7) and production (`cc625d89-dea7-4e52-9931-aaa86a10c821`, smoke 7/7). Rollback target `ab12e4e3`. Not yet re-tested in a real chat: Maryam presses the reorder form's Add to order once and the draft must hold the suggested quantity, not double.

- **2026-12-16** CLIENT.md sections 4 and 5 written from Maryam's pasted chat and a read-only check of production (order history shows Maryam approved PO-0012, PO-0013 and PO-0014; stock movements match the sales). Tests 1, 3, 4, 5 passed; test 2 failed in part (400-bag message: the model held the rice but saved the sugar). Fix written for test 2 (`record_stock_out` description): typecheck, 179 Worker tests, both checks, eval gate 25/25 ($0.418 of $0.90). NOT deployed. Note: the earlier double-add deploy went out without the eval gate that RELEASE.md asks for; this run covers its descriptions too. PO-0014 (56 piece) was cancelled by me on 17 December with PO-0008 and PO-0010 (old drafts) so the reorder form has something to suggest for the demo video.

- **2026-12-16** With my approval the test 2 fix was deployed: staging `d90c40ee-96cf-4e10-8635-2cc722542b66`, production `928a2ec4-1602-406f-8cbe-ffc96026f21a`, smoke 7/7 on both. Rollback target `cc625d89`. Maryam used a laptop, so the phone test stays not run.

---

**Next action:** Me: commit and push (NOTES.md, PLAN.md, the step-16.yml fix); record the demo and defence videos; read the four required pages and give Claude my choice; tag step-21-done; update the form.
