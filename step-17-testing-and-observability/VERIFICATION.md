# Verification: step 17

The four levels from [Agentic Application Verification](../docs/agentic-app-verification.md), for my live server `https://learn-mcp-step-17.akn-shazil-3.workers.dev/mcp`. Company under test: **Shazil Traders**. Other companies on the same branch: Abdullah Enterprise (dedicated database) and my test companies.

| Level | What ran | Result | Evidence |
| --- | --- | --- | --- |
| 1. Source code | `npm run typecheck`, `npm run check:architecture` (the rules in [ARCHITECTURE.md](ARCHITECTURE.md)), `npm run check:security` | pass | CI job `test` in [run 50328771225](https://github.com/shazilk-dev/learn-mcp/actions/runs/50328771225) (18 December 2026, commit `5710628`) |
| 2. Automated tests | Worker tests in the Workers runtime, SQL tests on real Postgres incl. cross-tenant, end-to-end tests as the Worker's role, and the eval set of 30 prompts (choice only, and live through the Claude API's MCP connector) | pass: 372, 153 and 5 tests; evals 30 of 30 and 8 of 8 | same CI run; [TESTING.md](TESTING.md); [evals/](evals/) result files |
| 3. Browser | A script (`verification/browser/driver.mjs`) drove claude.ai in a separate Chrome profile over the Chrome DevTools Protocol, 19 December 2026, as Shazil Traders' admin: 3 prompts from my eval set, each in a new chat. It saved the widget and the answer as screenshots and read the browser console | 3 of 3 pass: the sales chart showed March 2026 as PKR 401,490 from 27 orders (oracle case 1); the orders table showed SO-0210 on 11 Dec, PKR 5,970, as the newest order (oracle q7: one December order, 5,970); SO-0212, another company's order, was refused. 0 console errors | [verification/browser/](verification/browser/) |
| 4. Domain | 10 oracle cases from my eval prompts (incl. 2 cross-tenant and 1 planted), worked out from the raw tables on the production branch, compared with the tools' results over MCP | 9 of 9 real cases match; the planted case is caught | [verification/oracle.md](verification/oracle.md), [verification/oracle.sql](verification/oracle.sql) |

Before this file existed, the 30 eval prompts were also run **by people** in both clients on 11 December 2026 (me in claude.ai, my brother Abdullah in ChatGPT): claude.ai 29 of 30, ChatGPT 30 of 30. See [evals/manual-pass.md](evals/manual-pass.md). That is a manual pass, not level 3, because no agent drove the browser.

## The two design calls

The bootcamp leaves these to me. I was short of time, so I asked Claude to make them, and I keep them as they are:

- **Oracle cases and match rule:** taken from my eval prompts, so they are questions the client really asks: a month's money, a top-5 list, an average, one order's lines, an "anything never sold" list, a group-by over last year (a year edge), the monthly series, one case planted to fail, and two cross-tenant cases. Counts and money must be exact.
- **Browser driver:** a small Node script talking to Chrome over the DevTools Protocol, in a separate Chrome profile (the same one as my capstone). I signed in to claude.ai myself; the script never sees a password. Each prompt names the connector ("Use my Stockroom step 17 connector"), because several Stockroom connectors are on in my account and I wanted this server, not another step's.

## What failed and what I changed

- **Level 3, prompt 1 stopped for a permission.** "How did we do in March?" made claude.ai ask to run my server's `monthly-sales-review` skill. I clicked **Allow once** myself (the script does not approve anything). Then the chart and the answer came. Also, the first screenshot was taken before the chart had drawn; I took it again.
- **Every company was seeded with the same data**, so most answers are the same in every company and can't show whose data the tool read. I added case 9 (the all-time total, which differs because each company made its own orders later) and case 10 (an order number that exists only in another company). Both show the tool reads only Shazil Traders.
- **Case 8** was planted to fail (revenue at today's list price instead of the price paid), and it did: Rs 427,150 against the tool's Rs 401,490. This also shows why `order_items` keeps `unit_price`.
- **Still open from the manual pass:** prompt 21 in claude.ai picks `describe_schema` instead of `compare_designs` (see [NOTES.md](NOTES.md)).

## What this does not prove

- The oracle queries were written and run by Claude at my request (read-only, on production), and Claude also chose the cases and the match rule, because I was short of time. They read only the raw tables, but a mistake shared by the schema and the query would not show.
- Only Shazil Traders was checked at level 4; the dedicated-database company (Abdullah Enterprise) was not.
- Real volumes were not tested: about 210 orders per company.
