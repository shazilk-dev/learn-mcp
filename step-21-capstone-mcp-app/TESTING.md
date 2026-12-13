# Test plan

## Every test command

Run them from this folder. The SQL tests need Docker Desktop running and the throwaway Postgres 17 container (`.dev.vars.example` shows the one `docker run` line).

| Command | What it runs | Cost |
| --- | --- | --- |
| `npm test` | `test:worker`, then `test:sql` | free |
| `npm run test:worker` | Every Vitest file in `test/` and `tests/` (not `test/sql/`), inside the Workers runtime: real sign-in, real D1, the real MCP handler, the real Workflow; Neon is a recording fake | free |
| `npm run test:sql` | `test/sql/` against a real Postgres as `app_connector`: migrations, row-level security, triggers, every store function the tools call, two-connection races | free |
| `npm run typecheck` | `cf workers types`, then `tsc` for the server and for the widgets | free |
| `npm run check:architecture` | The boundaries in `ARCHITECTURE.md` | free |
| `npm run check:security` | Static checks behind `SECURITY.md` (token passthrough, HTML injection, hard-coded secrets, tracked secret files, guarded tools, banned old SDK, placeholder secrets) | free |
| `npm run build:widgets` | Builds the four screens into `src/widgets-generated.ts` (also runs before tests and typecheck) | free |
| `npm run preview:widgets` | The four screens with sample data in a browser, at 360 px or desktop, light or dark, for a person to look at | free |
| `npm run evals:gate` | The 25 prompts of `evals/cases.ts`, tool choice only, against the tool contract in `evals/tools.json`, on Claude Haiku. Fails below 22 of 25 | about $0.01 (needs `ANTHROPIC_API_KEY` in `.dev.vars`) |
| `npm run evals` | The same prompts against a live server (`--url`): choice, plus the read-only prompts through the MCP connector | a few cents; signs in with the read scope |
| `npm run smoke -- --url <server> --env <staging or production>` | After a deploy: `/health`, the environment, sign-in discovery, `/mcp` refuses no token and a forged token | free (Phase 7) |

Every eval run adds its cost to `evals/spend.json` (the same ledger as steps 17 to 20) and stops before passing the budget.

## The layers, and what only each one catches

| Layer | Catches what the others don't | Cannot catch |
| --- | --- | --- |
| **Unit** tests (in `test:worker`) | A wrong rule in one function: the confirmation seal, the scorer, widget helpers, the WhatsApp link | Wiring, sign-in, real SQL |
| **Integration** tests over MCP | Sign-in, scopes, roles, validation, confirmations, audit rows, log lines, the Workflow and how the tools drive it | Whether the SQL is right |
| **SQL** tests on a real Postgres | Wrong SQL, missing constraints, row-level security that doesn't hold, races (stock below zero, two drafts) | Whether the Worker sets the company correctly |
| **Architecture** check | A change that crosses a boundary while every test still passes | Behaviour |
| **Model** eval (25 prompts) | The model no longer picking the right tool or screen after a description changes | How a client draws the screen |
| **Manual** pass in each client (Phase 8) | Screens, forms, and how Claude, ChatGPT and the Android app behave | Anything not tried |

CI (`.github/workflows/step-21.yml`, Phase 7) will run typecheck, both checks, both test suites and the eval gate on every push.

## What is tested, and where

| Part of the server | Tests |
| --- | --- |
| Sign-in, discovery, client registration, CORS | `test/auth.test.ts` |
| Protocol, `tools/list`, annotations, schemas ChatGPT can read | `test/mcp.test.ts` |
| Scopes, confirmations and their seal, injected text, input limits, audit rows | `test/security.test.ts` |
| Roles (staff, manager, owner), demotion and removal, invitations, settings | `tests/tenancy/worker.test.ts`, `test/auth.test.ts` |
| The tenant context and router (shared tier) | `tests/tenancy/tenant.test.ts`, `test/production.test.ts` |
| Every query filters on the caller's company; only `db.ts` sets it | `test/query-check.test.ts` (runs all 27 tools against `test/fake-shop.ts`) |
| Stock: below zero, batches all or nothing, counts, concurrency | `test/sql/stock.test.ts`, `test/sql/tools.test.ts` |
| Purchase orders: drafts, status path, approval limit, WhatsApp link, deliveries, shortage claims | `test/sql/purchasing.test.ts`, `test/sql/tools.test.ts` |
| Catalog and price lists (formula cells, split prices) | `test/sql/tools.test.ts`, `test/security.test.ts` R4 |
| Reorder suggestions and the dashboard figures | `test/sql/tools.test.ts` |
| The four widgets: which tool opens which screen, payload size, source rules | `test/widgets.test.ts` |
| The order clock (Workflow): envelope checks, reminders, retries, demotion | `test/order-clock.test.ts`, `test/sql/clock.test.ts` |
| Resources and prompts | `tests/tenancy/resources.test.ts`, `tests/tenancy/worker.test.ts` |
| Row-level security and grants, table by table | `test/sql/roles.test.ts`, `test/sql/isolation.test.ts` |
| Cross-tenant suite (Karachi Kiryana using Noor Traders' skus and PO numbers) | `test/sql/tools.test.ts`, `test/sql/isolation.test.ts`, `tests/tenancy/worker.test.ts`, `tests/tenancy/resources.test.ts`, `test/sql/clock.test.ts` |
| Seed data stories | `test/sql/seed.test.ts` |
| Logs and traces | `test/observability.test.ts`, `test/production.test.ts` |
| `/health` and the saved tool contract | `test/release.test.ts` |
| The eval set and its scorer | `test/evals-score.test.ts` |
