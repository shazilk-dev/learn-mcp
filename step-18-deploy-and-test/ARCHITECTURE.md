# Architecture: the boundaries every change must stay inside

Coding agents write much of this server, and nobody reads every line. So the shape of the server is fixed here, and `scripts/check-architecture.sh` fails any change that crosses it. I decided these rules.

**How to change a rule:** a rule and the code it governs never change in the same commit. An agent may propose a change to a rule; I decide it.

## The shape

```
Claude / ChatGPT
      |  /mcp, with a token
index.ts ........ verifies the token, finds the company and role (secrets: here and auth.ts)
      |
server.ts + *-tools.ts ... one new server per request, for one company
      |            guard.ts: scope, audit row, one log line, one span (every tool)
      |
db.ts ........... the ONE door to Postgres: transaction + set_config(company)
tenant.ts ....... the ONE place that builds KV keys and Durable Object names
audit.ts ........ the ONE writer of audit_log
observe.ts ...... the ONE door to the logs and spans (trace.ts plugs in Cloudflare)
```

## The rules

| # | Rule | Why |
| --- | --- | --- |
| 1 | Only `src/db.ts` imports the database driver, opens or ends a transaction, or calls `set_config`. Widgets never import the driver. | Row-level security works only if the company is set, for that transaction only, before any query. One door means one place to get it right. |
| 2 | `org:` keys and Durable Object names are built only in `src/tenant.ts`. Nothing calls the KV namespace directly. | Two companies can never share a cache entry or an object by a typo. |
| 3 | Only `src/auth.ts` and `src/index.ts` read secrets. | A tool that can't read a secret can't leak it. |
| 4 | Server code never imports tests, scripts or database tools. Widgets never import server code. | Scripts hold the database owner's powers, and widget code runs in the user's browser. |
| 5 | No tool input has a company or user id field. | The company comes from the verified token, never from the model. |
| 6 | Only `src/audit.ts` writes `audit_log`. | The record of who did what has one format and no side doors. |
| 7 | Only `src/observe.ts` writes to the console. | "Never log secrets or personal data" has one place to be enforced. |
| 8 | Server code never writes a `workers.dev` address or a Cloudflare account id. Every difference between staging and production lives in `cloudflare.config.ts`, chosen with `--mode`. | A release changes one file, so code that works in staging is the same code that runs in production, and a hard-coded address can never point staging at production. |

## How they are enforced

```bash
npm run check:architecture
```

It prints the rule, the file and the line, and exits 1. It also fails if a folder is missing or a search breaks, so it can't pass by checking nothing. CI runs it on every push.

It reads text, so it can be fooled by code that builds a name at run time, by re-exports, and by statements split across lines. Its top comment lists these. It also says nothing about data: that each query filters by company is proved by tests.

| What a search can't prove | The test that proves it |
| --- | --- |
| Every query on a company table filters on `org_id` and runs inside the company's transaction | `test/query-check.test.ts` |
| Row-level security keeps companies apart in the database | `test/sql/isolation.test.ts`, `tests/tenancy/sql/` |
| One company can't read another's data through the running server | `test/e2e/isolation.e2e.test.ts` |
| The real `tools/list` offers no company or user id | `tests/tenancy/worker.test.ts` |
| Logs hold no arguments, results, emails or tokens | `test/observability.test.ts` |
