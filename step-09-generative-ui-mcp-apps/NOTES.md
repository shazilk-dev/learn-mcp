**Live MCP URL:** https://learn-mcp-step-09.akn-shazil.workers.dev/mcp (deployed 2026-12-06; answers 401 without a token, sign in from Claude or ChatGPT to use it)

# Step 09 notes: screens in the chat with MCP Apps

These notes say what I built, why, how to run it and what went wrong on the way. I built this step with Claude as my coding partner, and I reviewed the changes myself.

## What I built

The Step 08 sales server, now with three screens (React widgets) that show up inside Claude and ChatGPT. Every tool still gives a text answer too, so a chat app that shows no screens still works.

| Tool | Screen it opens | What you can do on the screen |
| --- | --- | --- |
| `list_orders` | **Orders table** | See the orders, go to the next or previous page, click an order number to open its lines |
| `get_sales_summary` | **Sales chart** | Columns by month, bars by product or customer, and a "Show the numbers" table behind the chart. A group below the company's sales threshold is marked |
| `open_order_form` (new) | **Order form** | Search a customer and products, set quantities, then click **Create order** |

- **`open_order_form` is new and creates nothing.** It is read-only and only opens the form. The order exists only after I click **Create order**, which calls the old `create_order` tool. I did not link the form to `create_order` itself, because then any call of that tool could save an order by accident.
- **The screens are `ui://` resources.** `src/widgets.ts` registers `ui://stockroom/orders-table.html`, `sales-chart.html` and `order-form.html` with the MCP Apps media type (`text/html;profile=mcp-app`). A tool points to its screen with `_meta.ui.resourceUri` (`registerAppTool` from `@modelcontextprotocol/ext-apps/server`).
- **Standard APIs only.** The widgets use `@modelcontextprotocol/ext-apps` (the `useApp` hook, `callServerTool`, host theme variables). No `window.openai`, nothing that only Claude or only ChatGPT understands.
- **One self-contained page per widget.** `npm run build:widgets` (`scripts/build-widgets.ts`) builds each React widget with Vite and `vite-plugin-singlefile` into one HTML file with the scripts and styles inside (about 466 KB each), then writes `src/widgets-generated.ts`, because a Worker has no disk to read files from. That generated file is git-ignored. `dev`, `test`, `typecheck` and `deploy` build the widgets first.
- **Descriptions tell the model which screen to use.** `list_orders` says it opens an ORDERS TABLE, `get_sales_summary` a SALES CHART, `open_order_form` a FORM, and each says what comes back as text in apps without screens.
- **A local test host.** `npm run preview:widgets` serves a small host (`widgets/preview/`) at http://localhost:4173. It uses the AppBridge from `ext-apps`, so the widget talks to it the way it talks to a real host. It has scenarios for normal, empty, error, long text, a hostile customer name and dark theme. It uses made-up data and no database.
- **Versions I pinned** (checked with `npm view` on 2026-12-06): `@modelcontextprotocol/ext-apps` 2.0.4 (the `latest` tag; 2.1.0 exists but is not tagged latest), `@modelcontextprotocol/client` and `core` 2.4.0 (the same as `@modelcontextprotocol/server` 2.4.0 and what `agents` 0.34.1 lists), `react` and `react-dom` 19.3.1, `vite` 8.4.1, `@vitejs/plugin-react` 6.3.1, `vite-plugin-singlefile` 2.3.4.
- **CI:** `.github/workflows/step-09.yml` at the repo root (the only file I put outside this folder). It is step 08's workflow with the step 09 paths. It runs the typecheck, the Worker tests, both database migrations, the SQL tests on a throwaway pgvector Postgres and the retrieval evals, with no secrets. The first runs failed for three reasons that were mine to fix (see the problems table). The run for commit `ebd00d6` ("step-09: make CI tests pass on a superuser Postgres") is green, 1 minute 11 seconds.

No database change was needed in this step, so there are no new migrations. The step still has its own Neon branches.

## Setup

| What | Value |
| --- | --- |
| Worker | `learn-mcp-step-09` |
| Neon, main project | branches `step-09` and `step-09-dev`, both made from `step-08` (shared database) |
| Neon, project `stockroom-enterprise` | branches `step-09` and `step-09-dev` (the dedicated enterprise database) |
| D1 | `learn-mcp-auth-09`, id `ced5caad-b363-4340-b0e1-eac59e680ed7` (new, so I signed up again) |
| KV namespace | `learn-mcp-step-09-settings`, id `b273293cbfd7400899b8aa5b198ea1fa` |
| Hyperdrive (shared) | `learn-mcp-step-09`, id `51eeb68f31c64b788707e4f07e1d733d`, caching disabled |
| Hyperdrive (enterprise) | `learn-mcp-step-09-enterprise`, id `993fe49ff38b4d408bfdae5a1767cb6a`, caching disabled |
| Workers AI | binding `AI`, variable `EMBEDDINGS=workers-ai` (unchanged from step 08) |
| Company "Shazil Traders" (shared tier) | `FWUlrpfrueZt99hDANMkqhOhIYTRQIac` |
| Company "Abdullah Enterprise" (enterprise tier) | `rrOnaMiu9EEQCraIUr6sxsijnanIQh16` |

Step 08 and all earlier Workers are untouched and still live. I checked every `/mcp` address with a plain request on 2026-12-07: steps 04 to 09 answer 401 (they want a token), and steps 01 to 03 answer 400 to my empty test request (they need a proper MCP request). All of them answer, so none is dead.

### How to run it

Connection strings, passwords and tokens never go into a chat or a commit.

1. Neon: make `step-09` and `step-09-dev` from `step-08` in both projects. Don't tick "Automatically delete branch after".
2. Copy `.dev.vars.example` to `.dev.vars` and fill in the owner strings of the two `-dev` branches and a new `BETTER_AUTH_SECRET`. Copy `env.embeddings.example` to `.env.embeddings`. Make `.env.production` with the owner strings of the two real `step-09` branches. All are git-ignored.
3. `npm install`, then `npm run db:migrate:all` (nothing new to apply, the branches already have 0001 to 0012), then `npm test` (builds the widgets, runs the Worker tests, then the SQL tests).
4. To look at the screens without Claude or ChatGPT: `npm run preview:widgets`, then open http://localhost:4173/?widget=orders-table&scenario=normal (other `widget` and `scenario` values are the links on that page).
5. `npx wrangler d1 create learn-mcp-auth-09`, `npx wrangler d1 migrations apply learn-mcp-auth-09 --remote`, `npx wrangler kv namespace create learn-mcp-step-09-settings`. Put the ids in `wrangler.jsonc`.
6. In each Neon project's SQL Editor, on branch `step-09`, give `app_connector` a new password (a branch copy inherits the old step's). Create the two Hyperdrive configs with `--caching-disabled` and put their ids in `wrangler.jsonc`.
7. Put a fresh `BETTER_AUTH_SECRET` on the Worker with `wrangler secret put`, then `npm run deploy`.
8. Sign up from Claude and ChatGPT. Find the company ids with `npx wrangler d1 execute learn-mcp-auth-09 --remote --command "SELECT id, name FROM organization"`.
9. Put the enterprise company on its database BEFORE seeding: `npm run tenants:set:prod -- --org <id> --tier enterprise --binding HYPERDRIVE_ENTERPRISE`. Seed: `npm run db:seed:mine:prod -- --org <id>` (add `--target HYPERDRIVE_ENTERPRISE` for the enterprise one). Embed: `npm run embed:prod -- --org <id> --policies traders --products`, and `--policies enterprise --products --target HYPERDRIVE_ENTERPRISE` for the enterprise one.

## Test results

| Check | Result |
| --- | --- |
| `npm run typecheck` (Worker and widgets) | passed |
| `npx vitest run` (Worker tests, offline test embedder) | 144 of 144 passed (129 from step 08, 15 new in `test/widgets.test.ts`) |
| `npm run test:sql` against the two `step-09-dev` Neon branches | 86 of 88 passed in the full run. The other 2, in `cross-tenant.test.ts`, stopped at the 30 second time limit. I ran that whole file again alone and it passed, 18 of 18. Later, after one test change (see the problems table), the whole suite passed 88 of 88 on Neon, and also 88 of 88 in CI |
| `wrangler deploy --dry-run` | worked. The upload is about 5.4 MB, 1.1 MB gzipped |
| CI workflow (GitHub Actions, `step-09`) | green on commit `ebd00d6` |

The 15 new tests (`test/widgets.test.ts`) check:

- exactly `list_orders`, `get_sales_summary` and `open_order_form` link to their `ui://` screen, and no other tool does;
- the descriptions name the screen, and say what to do in an app without screens;
- the three screens are listed with the MCP Apps media type, load nothing from outside, and are under 700 KB;
- two different users get the same page, and reading it touches no company data;
- `open_order_form` is read-only, makes no database query and says nothing is created;
- the widget source never uses `innerHTML` and the like, never uses a `<form>`, never uses `window.openai`, `fetch` or a company or user id;
- the small helpers (money, bar sizes, month names, quantity check).

The screens themselves are not covered by automatic tests that click through them. I checked them by hand in the preview host and in the real clients.

## Tenant isolation

- **The screens hold no company data.** The three HTML pages are the same for everybody. Everything a screen shows arrives in a tool result that the server built for the signed-in company only. A test reads each screen as two different users and gets the same page.
- **A screen never sends a company or user id.** The widgets call only `list_orders`, `get_order`, `find_customers_and_products` and `create_order`, with the same inputs the model uses (filters, a cursor, a name to search, customer id and lines). The company comes from the verified token and is set per transaction, with row-level security, exactly as in steps 06 to 08. A test fails if the widget source mentions a company or user id.
- **`create_order` from the form.** The form sends only the customer id and the product ids and quantities. Prices are today's list prices from the database, not from the form.
- **Proof in the databases.** After seeding I checked the real `step-09` databases with read-only queries:

| Database | Shazil Traders | Abdullah Enterprise |
| --- | --- | --- |
| Shared Neon database (`step-09`) | 209 orders, 3 documents, 18 passages, 17 embedded products | no rows |
| Enterprise Neon database (`step-09`) | no rows | 209 orders, 3 documents, 19 passages, 17 embedded products |

- **Proof in the real clients.** Both companies have an order called SO-0210, with a different customer and total (Shazil Traders: Khyber Wholesale, PKR 9,950; Abdullah Enterprise: Noor Grocers, PKR 5,220). Order numbers are counted per company, and the order made in ChatGPT is not in the Claude table.
- **What I did not test.** I did not write a separate test that drives a screen's callback through a host. A callback is an ordinary call of one of those four tools, and those tools are covered by the cross-tenant suite (`tests/tenancy/`), which passed.

## Testing in Claude and ChatGPT

I ran the screens in my own Claude (account `shazil.akn`, company Shazil Traders). My brother Abdullah ran them in ChatGPT with the second account (the `+enterprise` sign-in, company Abdullah Enterprise). The AI did not play the client.

| What | Claude (Shazil Traders) | ChatGPT (Abdullah Enterprise) |
| --- | --- | --- |
| "Show me my 10 latest orders" | Orders table with 10 orders appeared (`claude.png`). Next page works, and clicking an order number opens its lines (`claude-4.png`) | Orders table appeared with 10 orders, dark theme (`chatgpt.png`) |
| "Show me a chart of my sales by month for the last 12 months" | Column chart, 12 months, with the numbers table (`claude-3.png`) | The same chart in dark theme (`chatgpt-4.png`) |
| "I want to enter a new order" | Order form opened, order created: SO-0211, Khyber Wholesale, PKR 5,900 (`claude-2.png`) | Order form filled in with Noor Grocers, Basmati Rice 5kg x 2 and Canola Oil 1L x 2 (`chatgpt-2.png`), order created: SO-0210, PKR 5,220 (`chatgpt-3.png`) |

- Claude shows an "Unverified" label on the tool. That is normal for a custom connector that is not in a directory.
- The ChatGPT total checks out: 2 x 1,990 + 2 x 620 = 5,220.
- In Claude two demo orders were made (SO-0210 for 9,950 and SO-0211 for 5,900), not one. In ChatGPT one order was made.
- In Claude the chart's first tool call failed: the model sent a `group_by` value that is not `month`, `product` or `customer`. The server refused it with a clear message that lists the allowed values, and Claude corrected the call and retried. That is the input check working, not a bug.
- Both clients rendered the same React pages. ChatGPT showed them in its dark theme and Claude in its light theme, from the theme values the host sends.
- I did not test the clients' own error path from the real clients. Claude noticed a backwards date range itself and fixed it, and ChatGPT asked what I meant, so neither reached the server's error. The widget's error state I only checked in the preview host.

## Problems we hit and how we fixed them

### While building

| Problem | Cause | Fix |
| --- | --- | --- |
| The order form's search button did nothing in the preview host | The host's frame is sandboxed, and a sandboxed frame without `allow-forms` blocks a normal `<form>` submit. A real host may be just as strict | Removed the `<form>`. The search is a plain button plus the Enter key. A test now fails if a `<form>`, `onSubmit` or `type="submit"` comes back |
| Order number and date wrapped onto two lines when a customer name was very long | One long name squeezed the other columns | The order number and date never wrap, and long names wrap inside their own column |
| Month labels on the chart looked like "26-01" | I cut the last 5 characters of `2026-01` | A small `monthLabel` helper ("Jan 26"), tested. With many months only every third label is shown |
| The preview host went blank after I rebuilt the widgets | `build:widgets` first deleted the whole `widgets-dist` folder, which also held the preview host | It now only rebuilds each widget's own folder |
| One of my new tests failed on a number | I expected 8 widget source files and there are 7 | My count was wrong, not the code. Changed the number |
| `npm install` of the new packages took over five minutes | A slow install of Vite and React | Ran it in the background and waited. No change needed |
| Vite 8 and Vitest 5 might not work together | They share Vite | They did. Typecheck and all 129 old tests still passed |

### While deploying and testing

| Problem | Cause | Fix |
| --- | --- | --- |
| `tenants:set:prod` would have failed with "duplicate key" | A Neon branch copies the old step's data. The `step-09` branches still had step 08's enterprise company in the `tenants` table | I looked first with a read-only query, then approved deleting that one row in both `step-09` databases (step 08's own branches were not touched), then ran `tenants:set:prod` |
| Old companies' rows are still in the `step-09` databases | Same branch copy | Their companies don't exist in the new D1, so nobody can reach them. I left them |
| The first `embed:prod` runs stopped with `ECONNRESET` | The Neon connection dropped | Ran them again. The second run worked, and the read-only counts afterwards were right |
| Two SQL tests timed out at 30 seconds | Neon was slow | Ran that test file again alone: 18 of 18 passed. No code change |
| `BETTER_AUTH_SECRET` was set twice | Two Claude windows were open and both set a fresh secret | Whichever came last is used and nobody has seen it. I must not change it again, or sign-ins break |
| The deploy prompt was declined in one Claude window | It asked for approval and I had not approved that window | The deploy ran from another Claude window. I checked it myself: `/mcp` answers 401 and step 08 still answers 401 |
| The companies showed my email address, not names | Sign-up names a personal company after the email | I renamed them in D1 to "Shazil Traders" and "Abdullah Enterprise" before the screenshots |
| The new Hyperdrive needed its own password | A branch copy inherits the old `app_connector` password | I made a new random password for each project and created each Hyperdrive config from it, without ever seeing the password |
| CI failed: "Invalid workflow file" on line 62 | Two step names had a colon and a space in unquoted text, and YAML read that as a new key | Put both names in quotes and parsed the file before pushing again |
| CI failed: `node: .dev.vars: not found` | `db:migrate:all` uses `--env-file=.dev.vars`, and CI has no `.dev.vars` because it is git-ignored | The workflow runs `node scripts/migrate-all.ts` directly. The database strings already come from the job's `env` |
| CI failed: one SQL test, "nobody may TRUNCATE" | The CI Postgres container connects as `postgres`, a superuser, and a superuser can always TRUNCATE. On Neon my owner is an ordinary role | The test checks that the owner cannot TRUNCATE only when the owner is not a superuser, with a comment saying why. The check on the connector role is unchanged |
| In one early Claude run the table showed 20 orders when I asked for 10 | The model did not pass `limit` that time | No code change. When I asked again, Claude passed the limit and showed 10 (`claude.png`). The model chooses the limit, so it can differ between runs |

## In my words

- **How a tool gets a screen.** There are two separate pieces. The tool says in its `_meta.ui.resourceUri` which screen belongs to it, and a `ui://` resource holds the HTML page. The host (Claude or ChatGPT) sees that address, reads the resource, shows the page in a sandboxed frame and passes the tool result into it. The tool itself never returns HTML, it returns data.
- **Why every screen sits on top of a text answer.** Some chat apps show no screens, and the model itself reads the text, not the picture. So each tool still returns a short text summary and the structured data. The screen is an extra, not the only answer.
- **Why the pages are self-contained.** The frame blocks scripts and styles from other websites, so a page that loads something from a CDN just shows blank. The build puts everything inside one HTML file. Because nothing is loaded from outside, I declare no outside domains.
- **Why there is no `<form>` and no `window.open`.** The frame is sandboxed and does not allow forms or pop-ups unless the host adds them. So a page uses plain buttons and key handlers, and it calls tools through the host (`callServerTool`) instead of talking to the network itself.
- **Why customer names are shown as text.** A customer's name is data somebody typed. If I put it in the page as HTML, a name like `<img onerror=...>` would run code. React shows it as plain text, and a test fails if the widget code ever uses `innerHTML`. I checked it in the preview host with such a name.
- **Why the form uses a separate tool to open.** `open_order_form` only shows the form, so opening it can never save anything. Saving happens when I click **Create order**, which calls `create_order`. The button is locked while it works and after it succeeds, because calling `create_order` twice creates two orders.
- **Why the screens never send a company.** The company comes only from the verified token. A screen only passes filters, a cursor, names and ids, so a page, or text inside a page, can never ask for another company's data.
- **Why the data is paged and small.** Hosts cut tool results at about 150,000 characters, and a cut result breaks the page. `list_orders` returns at most 50 rows with a cursor, and the chart has at most 36 months, so the pages stay well under that.

## Acceptance test

I ran the screens myself in my own Claude (account `shazil.akn`, company Shazil Traders). My brother Abdullah ran them in ChatGPT with the second account (the `+enterprise` sign-in, company Abdullah Enterprise). The AI did not play the client, and the screenshots in this folder are from these real runs.

## Reflection

**What I learned.** A screen in the chat is just a small web page in a sandbox. The server sends the page once as a `ui://` resource, the tool points to it, and the page gets its data from the tool result and calls tools back through the host. The company never travels through the page, and every screen needs a text answer behind it.

**What was hard and how I got past it.** The hardest part was that I could not see how the pages behaved in a real chat while I built them. I made a small test host with the same bridge the real hosts use, and it showed me two real bugs before I deployed: the search form did nothing inside the sandbox, and long names squeezed the table columns. Setting up the new database branches, the second Hyperdrive and the stale enterprise row from the branch copy was also slow, and I got through it by checking with read-only queries before every write.

**What I will learn next on my own.**

- How to test a widget automatically in a real browser, so the screens are covered by tests that click, not only by my hands
- How to make the model pass things like `limit` when I say "10 latest"
- How hosts differ when they apply the page's security rules, so a page that works in Claude and ChatGPT keeps working
