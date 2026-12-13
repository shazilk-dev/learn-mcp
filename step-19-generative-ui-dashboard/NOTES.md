https://learn-mcp-step-19.akn-shazil-4.workers.dev/mcp

# Step 19 notes: Generative UI, an intent-driven sales dashboard

Date built: 13 December 2026. The Worker is `learn-mcp-step-19` on my fourth Cloudflare account (`learn-mcp-4`), with its own D1, KV, queues, Workflow and two Hyperdrive configs. The data is on Neon branch `step-19`, in my project for steps 14 to 20 and in its enterprise project.

## What I built

Stockroom's managers should ask a question and get the right screen, without menus. I built it with Claude as my coding partner.

- **One new tool, `show_dashboard`.** The model picks views from an approved list of nine: key figures, revenue trend, top products, top customers, recent orders, forecast, draft order, import status and report status.
- **A small widget library** (`widgets/src/library`): KPI cards, column and bar charts, a data table, a progress bar and a panel. One dashboard widget draws whatever views were asked for.
- **Periods "this quarter" and "last quarter"**, which follow the company's fiscal year.
- **The `monthly-sales-review` skill** now asks for a dashboard.
- **`DESIGN.md`** maps ten example requests to tools, views and skills.
- **A 20-prompt evaluation**: automatic (`npm run evals:dashboard`) and by hand (`EVAL-DASHBOARD.md`).

## How it works (in my words)

1. I ask a question. The model chooses the tool, the views and the period. It cannot send HTML, a number, a company or a user.
2. The server checks the views with Zod and takes the company from my sign-in token.
3. It reads Neon for sales, my Durable Object for my draft, and the Workflow for the report.
4. It returns the data for each view and a text answer, so it still works without a screen.
5. The widget draws each view with its component. When I click another period, it calls the same tool as me and tells the model the new period and totals.

## Decisions I made

- **Approved views, not model-written pages.** It is safer: every number comes from the server, and names from a CSV are drawn as text.
- **One tool for every combination**, not one tool for each screen.
- **No new SQL.** The dashboard uses queries that already filter by company and are tested against row-level security.
- **The forecast is called an estimate** and says how it is made (a straight line through the last six full months).
- **Only totals go to the model after a click**, never customer or product names.
- **One environment.** Step 18 practised staging and releases. This step adds one feature, so it has one Worker, and CI (`.github/workflows/step-19.yml`) only tests.

## Tenant isolation

Every view reads with the company from the token, and no tool takes a company or user id. The draft comes from the signed-in user's own Durable Object. Tests check that the second company's dashboard never shows the first company's data.

It also showed in the apps. Both companies hold the same demo data, but I made one new order in December in my company. My dashboard shows 1 order for this month (`claude-3.png`). The other company's dashboard shows 0 (`chatgpt-3.png`).

## Evidence

**Tests on the final code:** 386 Worker tests, 153 SQL tests and 5 end-to-end cross-company tests passed (SQL and end-to-end on a throwaway Postgres with pgvector). The architecture and security checks passed. `npm run smoke` passed against the live server, version `ca5b90de`.

**Automatic evaluation** (Claude Haiku 5.5, result files in `evals/`): the 20 dashboard prompts scored 17, then 19 after I made two descriptions clearer, then 18 after the last wording change. One miss in the last two runs asked for November and the model chose "last month", which is the same month. The 30 prompts from step 18 scored 29 of 30 with the new tool added. All my API use so far is $0.39.

**Client tests**, 13 December 2026, all 20 prompts in `EVAL-DASHBOARD.md`:

- **claude.ai**, run by me (first company, shared database). Right tool 17 of 20 the first time. After the fix, the four retested prompts all showed a dashboard.
- **ChatGPT**, run by my brother Abdullah (second company, its own database). Right tool 20 of 20.
- In both apps, clicking a period changed the figures, and "why did it change?" was answered about that period.

## Problems found

- **Claude drew a single chart for overview questions.** "How did we do last quarter?" opened the sales chart, not the dashboard. My guess is that Claude searches for tools and found the summary tool first. I added a short server instruction and moved the overview words to the start of the tool description. The retest showed the dashboard.
- **"1 orders"** on screen. Fixed to "1 order".
- **ChatGPT stopped a confirmation.** When setting a sales target, the first call asked Abdullah to type `CHANGE`. The second call never reached my server (checked in the logs), and ChatGPT said it was blocked. Nothing changed, which is the safe result. I did not fix this: the block was before my server.

## Where generative UI helped, and where a fixed screen is better

**It helped** when the question was open or mixed. "My draft order and my import" or "figures and biggest customers" became one screen. I did not need a menu or a new page for each mix.

**A fixed screen is better:**

- for a task with steps, like entering an order or approving a report. Those keep their own screens;
- for one number or one ranking, where a single chart is enough;
- for something checked every morning, where it must look the same every time. The model's choice is not guaranteed: Claude picked a chart the first time and a dashboard after my change.

One limit I saw: "last quarter's sales forecast" has no real meaning, because the forecast always looks ahead. Claude said so in its answer. ChatGPT also drew its own extra chart under my forecast (`chatgpt-4.png`), which my server cannot control.

## How to run it

`npm ci`, `npm run check:architecture`, `npm run check:security`, `npm run typecheck`, `npm run test:worker`. SQL and end-to-end tests need a throwaway Postgres with pgvector (see `.dev.vars.example`). `npm run preview:widgets` shows the widgets with sample data.

## Screenshots

- `claude.png`: claude.ai, "How did we do last quarter?", after the fix.
- `claude-2.png`, `claude-3.png`, `claude-4.png`: "Give me an overview of last month", "Are we on target this month?" and "Show me last quarter's sales forecast", before the fix.
- `chatgpt.png` to `chatgpt-4.png`: the same four questions in ChatGPT.

## Reflection

- **What I learned:** the model can choose the screen safely if it can only pick from a list, and the server supplies every number.
- **What was hard and how I got past it:** the automatic evaluation passed a question that real Claude got wrong. I found it by testing in the app, checked the server logs, changed the wording and tested again.
- **What I will learn next on my own:** how to measure tool choice inside the real apps, not only through the API.
