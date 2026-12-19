# Verification: step 18

The four levels from [Agentic Application Verification](../docs/agentic-app-verification.md). In this step they are a **release gate** (see [RELEASE.md](RELEASE.md)): before I approve production, levels 3 and 4 run again on **staging**, `https://learn-mcp-step-18-staging.akn-shazil-4.workers.dev/mcp`. Company under test: **Shazil Traders (staging)**.

Commit checked: `5710628` (the merge of 18 December 2026). CI put it on staging. I did **not** release it to production: it changes only files outside the server, so I rejected the production deploy, and production stays on version `12568f2e`.

| Level | What ran | Result | Evidence |
| --- | --- | --- | --- |
| 1. Source code | `npm run typecheck`, `npm run check:architecture` ([ARCHITECTURE.md](ARCHITECTURE.md)), `npm run check:security` | pass | CI job `test` in [run 50328771251](https://github.com/shazilk-dev/learn-mcp/actions/runs/50328771251) |
| 2. Automated tests | Worker, SQL (incl. cross-tenant) and end-to-end tests; the eval gate (30 prompts, at least 28 needed); on staging: the smoke test and the cross-tenant suite | pass: 374, 153 and 5 tests; eval gate 30 of 30; staging smoke and cross-tenant suite (153) pass | same CI run, jobs `test`, `eval-gate`, `deploy-staging`; [TESTING.md](TESTING.md) |
| 3. Browser | A script (`verification/browser/driver.mjs`) drove claude.ai on **staging** in a separate Chrome profile over the Chrome DevTools Protocol, 19 December 2026, as Shazil Traders (staging)'s admin: 3 prompts, each in a new chat, each naming the staging connector | 3 of 3 pass: the sales chart showed "2026: PKR 3,452,130 from 192 orders" (oracle case 3); the orders table's newest order is SO-0209 of 25 Nov (this company has no December order, as the oracle said); SO-0210, which exists only in other companies, was refused. 0 console errors in the first chat (the console was not read in the other two) | [verification/browser/](verification/browser/) |
| 4. Domain | 10 oracle cases (step 17's, incl. 2 cross-tenant and 1 planted), worked out from the raw tables on the **staging** branch, compared with the staging tools over MCP | 9 of 9 real cases match; the planted case is caught | [verification/oracle.md](verification/oracle.md), [verification/oracle.sql](verification/oracle.sql) |

## The two design calls

The bootcamp leaves these to me. I was short of time, so I asked Claude to make them, and I keep them as they are:

- **Oracle cases and match rule:** the same cases as step 17, so a release is checked against questions the client really asks, plus two cross-tenant cases and one planted case. Counts and money exact.
- **Browser driver:** the same small Node script as step 17 and my capstone, talking to Chrome over the DevTools Protocol in a separate Chrome profile. I signed in to claude.ai myself. The staging connector asks before each tool call, and I clicked **Allow once** myself each time; the script approves nothing.

## What failed and what I changed

- **Level 3, first try: the staging connector was not switched on for chats**, so Claude said it could not load its tools. It did not fall back to the step 17 connector, which also had the numbers; it said so and stopped. I switched the staging connector on and ran it again.
- **The release checklist had no verification gate.** I added it to [RELEASE.md](RELEASE.md): rerun the oracle and the browser check on staging, and update this file, before approving production.
- **Staging holds copies of the step 17 companies** (the staging branch was made from step 17's), and three companies have exactly the same totals. So the all-time total can't prove isolation here; case 10 (order numbers that exist only in other companies, refused) does.
- **Case 8** was planted to fail and did.

## What this does not prove

- The oracle queries were written and run by Claude at my request (read-only), and Claude also chose the cases and the match rule, because I was short of time.
- Level 4 ran on staging, as the gate asks; production was checked only by the smoke test and the people who tested it in step 18 (me in claude.ai, my brother Abdullah in ChatGPT).
- Real volumes were not tested.
