# Architecture: the boundaries every change must stay inside

Coding agents write much of this server, and nobody reads every line. So the shape of the server is fixed here, and `scripts/check-architecture.sh` fails any change that crosses it. I decided these rules.

**How to change a rule:** a rule and the code it governs never change in the same commit. An agent may propose a change to a rule; I decide it.

## The shape

```
Claude / ChatGPT
      |  /mcp, with a token
index.ts ............ verifies the token, re-reads the person's role, builds the tenant context
      |               (secrets are read only here and in auth.ts)
server.ts ........... one new server per request, for one company
      |   guard.ts: scope, role, audit row, one log line, one span (wraps every tool)
      |
*-tools.ts .......... the contract the model sees: names, descriptions, Zod schemas, annotations, text
      |               (stock-tools, order-tools, catalog-tools, company-tools; resources.ts, prompts.ts)
      |
store modules ....... the rules and the SQL, taking a `query` function
      |               (stock, purchasing, catalog, insights, settings, members, order-clock)
db.ts ............... the ONE door to Postgres: transaction + set_config(company)
      |
Neon (row-level security, triggers)

order-runs.ts ....... the ONE door from the tools to the order clocks (start, wake, stop)
order-workflow.ts ... each purchase order's clock: reads the order, writes reminders as service:order-reminders
tenant.ts ........... the ONE place that builds org: names and Workflow run ids
audit.ts ............ the ONE writer of audit_log
observe.ts .......... the ONE door to the logs and spans (trace.ts plugs in Cloudflare)
whatsapp.ts ......... the ONE place that builds a wa.me link
```

## The rules

| # | Rule | Why |
| --- | --- | --- |
| 1 | Only `src/db.ts` imports the database driver, opens or ends a transaction, or calls `set_config`. Widgets never import the driver. | Row-level security works only if the company is set, for that transaction only, before any query. One door means one place to get it right. |
| 2 | `org:` and `org-` names (log labels aside) are built only in `src/tenant.ts`. This product has no KV namespace, Durable Object or Queue, in the code or in `cloudflare.config.ts`. | Two companies can never share a name by a typo. A draft order is a Neon row and a price list fits one transaction (PLAN.md 2.7), so adding one of those stores is a design change I decide, not something an agent slips in. |
| 3 | Only `src/auth.ts` and `src/index.ts` read secrets. | A tool that can't read a secret can't leak it. |
| 4 | Server code never imports tests, scripts, `db/` or evals. Widgets never import server code. | Scripts hold the database owner's powers, and widget code runs in the user's browser. |
| 5 | No tool input has a company or user id field. | The company comes from the verified token, never from the model. |
| 6 | Only `src/audit.ts` writes `audit_log`. | The record of who did what has one format and no side doors. |
| 7 | Only `src/observe.ts` writes to the console. | "Never log secrets or personal data" has one place to be enforced. |
| 8 | Server code never writes a `workers.dev` address or a Cloudflare account id. Every difference between staging and production lives in `cloudflare.config.ts`, chosen with `--mode`. | Code that works in staging is the same code that runs in production, and a hard-coded address can never point staging at production. |
| 9 | SQL is written only in the store modules (`db`, `audit`, `auth`, `tenant`, `members`, `settings`, `stock`, `purchasing`, `catalog`, `insights`, `order-clock`). Tool files, the server, the guard, resources, prompts and the Workflow ask a store module. | The SQL tests run the exact functions the tools call, as the app's role, so every query a tool can send is tested against real row-level security. A query written inside a tool file would skip those tests. |
| 10 | Only `src/order-runs.ts` starts, wakes or stops an order's clock, and only `src/order-workflow.ts` defines a Workflow. The clock never imports the tools' store modules. | The clock acts for no person (PLAN.md 2.6): it can read the order and write reminders through `order-clock.ts`, and nothing else. It can't approve, receive goods or change stock, even by a bug. |
| 11 | Only `src/whatsapp.ts` builds a `wa.me` link. | The link is made from text people typed (product names, numbers). One place checks the number and encodes the message (SECURITY.md R8). |

## How they are enforced

```bash
npm run check:architecture
```

It prints the rule, the file and the line, and exits 1. It also fails if a folder is missing or a search breaks, so it can't pass by checking nothing. CI runs it on every push. In Phase 6 each new rule was proved by planting one violation per rule in a throwaway file and seeing it fail.

It reads text, so it can be fooled by code that builds a name at run time, by re-exports, and by statements split across lines. Its top comment lists these. It also says nothing about data: that each query filters by company is proved by tests.

| What a search can't prove | The test that proves it |
| --- | --- |
| Every query on a company table filters on `org_id` and runs inside the company's transaction | `test/query-check.test.ts` (all 27 tools) |
| Row-level security keeps companies apart in the database | `test/sql/isolation.test.ts`, `test/sql/roles.test.ts` |
| One shop can't reach another's data through the tools | `test/sql/tools.test.ts` (cross-tenant), `tests/tenancy/worker.test.ts` |
| The real `tools/list` offers no company or user id | `tests/tenancy/worker.test.ts`, `test/mcp.test.ts` |
| The clock does nothing for a forged or foreign envelope | `test/order-clock.test.ts` |
| Logs hold no arguments, results, emails or tokens | `test/observability.test.ts` |
