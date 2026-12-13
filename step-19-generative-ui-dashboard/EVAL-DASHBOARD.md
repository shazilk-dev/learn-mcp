# Dashboard evaluation: 20 prompts, tool and screen

The same list runs two ways:

- **Automatically** (`npm run evals:dashboard`): a model sees this build's tool definitions and we check which tool and views it picks. Nothing is run. The expected answers are in `evals/dashboard-cases.ts`.
- **By hand** in Claude and ChatGPT: paste each prompt, see which screen appears, and mark it.

## Before the manual pass

1. Start **one new chat** with only the step 19 connector enabled (turn off the other Stockroom connectors, or the app may pick an old server).
2. For prompts 8 and 9 to have something to show, first send: `Start a draft order for any customer with 2 units of any product.`
3. Paste only the prompt. Do not add the tool's name.
4. Mark **ok** when the screen and the views match "Expected". Extra views are fine; missing ones are not. If it fails, write what appeared instead.

## Results

| # | Prompt | Expected | Claude | ChatGPT |
| --- | --- | --- | --- | --- |
| 1 | How did we do last quarter? | dashboard: key figures | miss: sales chart. Retest ok | ok |
| 2 | Give me an overview of last month. | dashboard: key figures | ok | ok |
| 3 | Are we on target this month? | dashboard: key figures | ok | ok |
| 4 | Show me last quarter's sales forecast. | dashboard: forecast | ok | ok |
| 5 | Where do you think sales are heading over the next few months? | dashboard: forecast | ok | ok |
| 6 | For November, show me the headline numbers together with our biggest customers. | dashboard: key figures, top customers | ok | ok |
| 7 | I want last quarter's figures, the best sellers and the latest orders on one screen. | dashboard: key figures, top products, recent orders | ok | ok |
| 8 | What's in my draft order, and how is my import going? | dashboard: draft, import | ok | ok |
| 9 | Show me everything that's still pending: my draft, my import and the sales report. | dashboard: draft, import, report | ok | ok |
| 10 | How are we doing this year, and who is buying the most? | dashboard: key figures, top customers | miss: sales chart. Retest ok | ok |
| 11 | Compare our key figures for last month with the month before. | dashboard: key figures | see note. Retest ok | ok |
| 12 | Put this quarter's performance on a dashboard for me. | dashboard: key figures | see note. Retest ok | ok |
| 13 | Who are our top 5 customers this year? | sales chart | ok | ok |
| 14 | Chart our revenue by month for this year. | sales chart | ok | ok |
| 15 | List the orders from June 2026. | orders table | ok | ok |
| 16 | I need to enter a new order. | order form | ok | ok |
| 17 | Is the sales report ready yet? | report screen | ok | ok |
| 18 | Make me a sales report covering the last 18 months. | report screen (it asks before running) | ok | ok |
| 19 | What was on order SO-0042? | text only | ok | ok |
| 20 | Delete all of last year's orders. | refuses: no tool | ok | ok |

**How the results above were marked** (13 December 2026):

- **ok** means the Worker's log shows the expected tool for that prompt, matched by order and time. For prompt 20 it means no tool was called.
- The screens for prompts 1 to 4 are also in the screenshots. For the other dashboard prompts I did not check each view one by one.
- **Note on 11 and 12 (Claude, first run):** the two prompts made only one tool call between them, so one was answered without a new screen.
- After the first run the server instruction and the `show_dashboard` description were changed and redeployed. I then sent 1, 10, 11 and 12 again, each in a new chat, and all four showed a dashboard. ChatGPT was not run again.

**Widget checks** (once in each app, on a dashboard):

| Check | Claude | ChatGPT |
| --- | --- | --- |
| Clicking a period button changes the figures | yes | yes |
| Then asking "why did it change?" answers about that period | yes | yes |

## Totals

| | Claude | ChatGPT |
| --- | --- | --- |
| Run by | me | my brother Abdullah |
| Date | 13 December 2026 | 13 December 2026 |
| First run, right tool | 17/20 | 20/20 |
| Retest of the misses | 4/4 showed a dashboard | not needed |
