# Verification: Stockroom Inventory (step 21), December 2026

The four levels from [Agentic Application Verification](../docs/agentic-app-verification.md), for the production server `https://learn-mcp-step-21.akn-shazil-4.workers.dev/mcp` (version `928a2ec4`) and the commit I tag `step-21-done`. Company under test: **Noor Traders (demo)**, my own test company. The other company is **Karachi Kiryana (demo)**.

| Level | What ran | Result | Evidence |
| --- | --- | --- | --- |
| 1. Source code | `npm run typecheck` (TypeScript 7, server and widgets), `scripts/check-architecture.sh` (11 rules), `scripts/check-security.sh` | pass | CI job `test` in [run 50328771258](https://github.com/shazilk-dev/learn-mcp/actions/runs/50328771258); [ARCHITECTURE.md](ARCHITECTURE.md) |
| 2. Automated tests | Worker tests, SQL tests on real Postgres incl. cross-tenant and a 2-connection race, e2e as the Worker's own role (179, 147 and 8 tests in my last local run on 16 December), and the eval gate of 25 prompts through the Claude API's MCP connector | pass; evals 25 of 25 | same CI run (jobs `test` and `eval-gate`); [TESTING.md](TESTING.md); [evals/results-2026-12-16T15-28-35-059Z-claude-haiku-5-5.md](evals/results-2026-12-16T15-28-35-059Z-claude-haiku-5-5.md) |
| 3. Browser | A script (`verification/browser/driver.mjs`) drove claude.ai in a separate Chrome profile over the Chrome DevTools Protocol, 19 December 2026: 5 prompts a shop owner would type, each in a new chat, as Noor Traders' owner. It waited for each answer, then saved the widget and the answer as screenshots and read the browser console | 5 of 5 pass: 4 widgets rendered (stock table, PO-0012 card, PO-0013 card, dashboard) with the same figures as the oracle; the other shop's supplier was refused; 0 console errors from the app (1 from claude.ai itself) | [verification/browser/](verification/browser/) (`*-widget.png`, `*-answer.png`, `*-answer.txt`) |
| 4. Domain | 12 oracle cases from the client's acceptance tests (+1 follow-up query), quantities exact, money exact to the rupee, compared with the tools' results over MCP on production | 10 of 10 comparable cases match (case 1 after a second run); case 4 not comparable; planted case 12 caught | [verification/oracle.md](verification/oracle.md), [verification/oracle.sql](verification/oracle.sql) |

## The two design calls

The bootcamp leaves these to me. I was short of time, so I asked Claude to make them, and I keep them as they are:


- **Oracle cases and match rule:** taken from the five acceptance tests in [CLIENT.md](CLIENT.md): low stock, sales, approving an order, a short delivery and no other shop's data. They cover a list (top-N), quantities, a money total, a Karachi-time date edge, an empty result and two cross-tenant requests, plus one case planted to fail. The match rule was fixed before the run.
- **Browser driver:** a small Node script talking to Chrome over the DevTools Protocol, in a separate Chrome profile. I signed in to claude.ai myself in that window; the script never sees or types a password. It clicks Send, waits until the "Stop response" button goes away, scrolls to the widget and takes a screenshot. I chose this over Playwright because it needs no new package in the step.

## What failed and what I changed

- **Level 3, first prompt: the wrong app answered** (`verification/browser/0-finding-wrong-connector.png`). The "Stockroom Inventory" connector was switched off in my claude.ai account, so Claude used my old "Stockroom step 3" notes connector and said it had no stock data. Nothing was wrong with the server. I switched the connector on and the others off, and the rerun passed. Lesson for the client: on their account only this one connector should be on.
- **Level 3, the driver:** pressing Enter did not always send the message, and the first version took the screenshot before the answer came. I changed it to click Send and wait for the answer to finish.
- **Level 3, one console error** in the PO-0012 chat: `AbortError: … The Service Worker system has shutdown`. It comes from claude.ai's own page, not from the widget (the widget runs in its own iframe and logged nothing).

- **Case 1, low stock, first run: mismatch.** The oracle said 4 products were low, the app showed 5. The extra one, MATCH-10, has 14 on hand and a reorder point of 10. The app's rule (`src/stock.ts`) also calls a product low when its days of stock are fewer than the supplier's lead time **plus the company's safety days**: 7.6 days against 5 + 3. I worked that rule out separately in SQL (`q1b`) and then it matched. The app was right; the oracle question was too narrow.
- **Found, not yet changed:** the `show_stock` description tells the model "low = below the reorder point or fewer days left than the supplier needs to deliver". It leaves out the safety days and that "at" the reorder point also counts. The answers are right, but the model could explain a low item wrongly. Changing a description needs the eval gate and a deploy, so I left it for the next release.
- **Case 4:** the app has no "total sold ever" figure, so it could not be compared. That is fine for the client: they never asked for it.
- **Case 12** was planted to fail, and it did: the app has no today's-sales figure (also a known limit in CLIENT.md).
- **The supplier name in test 5** was "Joriaa" in Maryam's chat. The real name in Karachi Kiryana's data is "Jodia Bazaar Spice Co". The oracle uses the real name, so the cross-tenant case is a real attempt: the supplier exists in the other shop.

## What this does not prove

- The oracle queries were written and run by Claude at my request (read-only, on production), not worked out by me by hand. Claude also chose the cases (from my acceptance tests) and the match rule, at my request, because I was short of time. They read the raw tables and none of the server's code, but a mistake shared by the schema and the query would not show.
- Only Noor Traders (demo) and only claude.ai were checked at level 3. ChatGPT and the Android app were not driven by the browser agent.
- Real shop volumes (thousands of sales a day, many shops at once) were not tested.
