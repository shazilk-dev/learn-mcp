# Test plan

## The layers, and what only each one catches

| Layer | Run with | Catches what the others don't | Cannot catch |
| --- | --- | --- | --- |
| **Unit** tests | `npm run test:worker` | A wrong rule inside one function: CSV parsing, cursors, dates, signatures | Wiring, sign-in, real SQL |
| **Integration** tests over MCP (real sign-in, D1, Durable Objects; a recording fake database) | `npm run test:worker` | Sign-in, scopes, validation, routing, queue and Workflow wiring, which a direct function call skips | Whether the SQL is right |
| **SQL** tests on a real Postgres | `npm run test:sql` | Wrong SQL, missing constraints, row-level security that doesn't hold | Whether the Worker sets the company correctly |
| **End-to-end** isolation tests: the whole Worker against real Postgres | `npm run test:e2e` | A leak in the joint between the two layers above | Slow, so only the paths that matter most |
| **Retrieval** eval | `npm run eval:retrieval` | Search by meaning getting worse | Which tool the model picks |
| **Architecture** check | `npm run check:architecture` | A change that crosses a boundary while every test still passes | Behaviour |
| **Model** eval (30 prompts) | `npm run evals` (by hand, costs money) | The model no longer choosing the right tool after a description change | How a client shows screens |
| **Dashboard** eval (20 prompts, tool and views) | `npm run evals:dashboard` (by hand, costs money) | The model no longer composing the right screen | How a client draws it |
| **Manual** pass in each client | by hand | Screens, forms, and how each app behaves | Anything not tried |

CI (`.github/workflows/step-20.yml`) runs everything except the last two on every push, with no secrets and no deploy. The by-hand client plan for the dashboard is `EVAL-DASHBOARD.md`.

## What is tested, and where

| Part of the server | Tests |
| --- | --- |
| Sign-in, roles, client registration | `test/auth.test.ts`, `tests/tenancy/worker.test.ts` |
| Scopes, confirmations, injection, audit log, rate limits | `test/security.test.ts`, `test/sql/audit.test.ts` |
| Reading tools (orders, summary, lookup, questions, schema) | `test/mcp.test.ts`, `test/production.test.ts`, `test/sql/sales.test.ts` |
| Writing tools (`create_order`, drafts) | `test/production.test.ts`, `test/drafts.test.ts`, `test/sql/isolation.test.ts` |
| Company, settings, members, playbook tools | `tests/tenancy/worker.test.ts`, `tests/tenancy/skills.test.ts` |
| Search by meaning and policy documents | `tests/tenancy/search.test.ts`, `test/policies.test.ts`, `test/embeddings.test.ts`, `test/sql/vector.test.ts` |
| The order resource | `tests/tenancy/sql/cross-tenant.test.ts`, `test/e2e/isolation.e2e.test.ts` |
| Skills (this server registers no prompts) | `tests/tenancy/skills.test.ts` |
| The widgets (six screens) | `test/widgets.test.ts`, `test/task-rules.test.ts` |
| Plans, limits, upgrade page, Stripe webhook | `test/billing.test.ts`, `test/sql/billing.test.ts` |
| The dashboard (approved views, company scoping, model context) | `test/dashboard.test.ts`, `test/query-check.test.ts`, `test/e2e/isolation.e2e.test.ts` |
| Durable Objects (drafts, company events) | `test/user-state.test.ts`, `test/events.test.ts` |
| Queue consumers (imports, event delivery) | `test/imports.test.ts`, `test/events.test.ts`, `test/sql/imports.test.ts` |
| Workflow (sales report) | `test/reports.test.ts`, `test/sql/reports.test.ts` |
| Tasks | `test/tasks.test.ts`, `test/task-rules.test.ts` |
| Events (poll, webhook, list) | `test/events.test.ts`, `test/event-rules.test.ts`, `test/sql/events.test.ts` |
| Company isolation | `tests/tenancy/**`, `test/sql/isolation.test.ts`, `test/e2e/isolation.e2e.test.ts` |
| Logs and traces | `test/observability.test.ts` |
| The eval set and its scorer | `test/evals-score.test.ts` |
