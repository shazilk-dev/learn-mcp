# Step 17 notes: Testing and observability

Live server: https://learn-mcp-step-17.akn-shazil-3.workers.dev/mcp
Route: FDE Hackathon
Hours: build sessions 5 · at home 1.5 · total 6.5

Date built: 11 December 2026. Worker `learn-mcp-step-17` on my third Cloudflare account (`learn-mcp-3`). Neon branch `step-17` (child of `step-16`) in my Neon project for steps 14 to 20 and in its enterprise project.

## What I built

Stockroom now has paying companies, so "it worked when I tried it" is not enough. This step adds no new business feature. It lets me change the server with confidence and find out what happened when something goes wrong. I built it with Claude as my coding partner.

- **Tests**: the Worker tests from earlier steps, 5 new end-to-end tests (the whole Worker against a real Postgres, three companies, two databases) and tests for the logs and traces. `TESTING.md` is the test plan: what each layer catches that the others do not.
- **Evals**: 30 prompts in `evals/cases.ts`, each with the expected tool, arguments and screen, and `npm run evals`.
- **Logs and traces**: one JSON line per request, custom spans around the database, queues, Workflow and webhooks, and `OBSERVABILITY.md`.
- **Architecture rules**: `ARCHITECTURE.md` with 7 rules, and `scripts/check-architecture.sh`.
- **CI**: `.github/workflows/step-17.yml` runs on every push.

## How it works (in my words)

1. Every request gets one main log line. If a tool ran it is `tool_call`, otherwise `mcp_request`. It says who, which company, which tool, how it ended and how long it took. It never holds arguments, results, emails, tokens or an error's message.
2. Cloudflare does not trace Postgres over Hyperdrive, and does not carry a trace across a queue. So I add spans around database work, and a queue message or Workflow carries the sender's trace id, so later work can be linked back.
3. The end-to-end tests sign in for real and call the Worker the way Claude does, against a real Postgres. They try to reach another company's data and expect to fail.
4. The evals have two parts. First the model only chooses a tool, from the live server's `tools/list`, and nothing runs. Then a few read-only prompts really run through the Claude API's MCP connector. The sign-in asks for the read scope only.
5. The architecture check reads the source and fails a change that crosses a boundary, even when every test still passes.

## The architecture check, and the failure it printed

I decided these rules: only `src/db.ts` touches the database driver, transactions and the company setting; only `src/tenant.ts` builds `org:` keys and Durable Object names; only `src/auth.ts` and `src/index.ts` read secrets; server code never imports tests or scripts; no tool input has a company or user id; only `src/audit.ts` writes the audit log; only `src/observe.ts` writes to the console.

To prove it works, I added `import pg from "pg";` to a tool file without committing it. The check printed:

```text
FAIL rule 1: only src/db.ts imports the database driver
    src/search-tools.ts:1:import pg from "pg";
```

and exited with code 1. After undoing the edit it printed `check-architecture: all rules hold`. I also broke each of the other rules on a throwaway copy, and removed a folder. All of them failed, so the check cannot pass by finding nothing. It reads text, so its top comment lists what it cannot catch.

## Evals

Model: Claude Sonnet 5.5, against my live server.

| Run | Choice only | Live (MCP connector) | What it showed |
| --- | --- | --- | --- |
| 1 | 30 of 30 | 8 of 8 | Too generous: for "top 5 customers" and "best-selling products" the model chose `answer_business_question`, which shows no chart, and my scorer still marked the screen "ok" |
| 2 | 30 of 30 | 8 of 8 | After rewording two tool descriptions and making the scorer strict: both prompts now use `get_sales_summary`, with the chart |

Both result files are in `evals/`. All my API use, including a cheap trial run, cost $0.34.

### Tools that overlap, and what I decided

| Overlap | Decision |
| --- | --- |
| `get_sales_summary` and `answer_business_question` (monthly revenue, top customers, top products) | Reworded both descriptions, so these go to the tool with the chart. I did not remove the questions this late |
| `generate_sales_report` and `start_sales_report` | Keep: one is for apps with Tasks and any whole months, the other for a calendar year in apps without Tasks. The model chose correctly |
| `find_customers_and_products` and `find_products` | Keep: one searches by name, the other by meaning |
| `open_order_form`, `create_order` and the draft tools | Keep: they cover apps with and without screens, and orders collected over several messages |

## Manual pass

On 11 December 2026 I ran prompts in claude.ai (company Shazil Traders) and my brother Abdullah ran them in ChatGPT (company Abdullah Enterprise). All 30 prompts, each in a new chat. I checked the calls against the audit log (prompt 30 calls no tool, so it is recorded as we saw it). The full table is `evals/manual-pass.md`.

- **claude.ai: 29 of 30.** Prompt 21 ("why did our old spreadsheet show the same customer in two different cities?") failed. Claude read the schema and said it could not see the spreadsheet, although `compare_designs` reads it. The automated eval and ChatGPT chose the right tool.
- **ChatGPT: 30 of 30.**

For the fail I added one sentence to `describe_schema`, pointing to `compare_designs`, redeployed and tried again. The log shows claude.ai fetched the new tool list, then called only `describe_schema` again and said it did not have the spreadsheet. So it is still a fail, and I did not keep retrying until it passed. My next idea is to say it in the server's instructions, so the model knows before it loads any tool. The second eval run was made just before this sentence was added.

## Real problems found, and how I fixed them

- **Claude could not connect.** Sign-in and consent worked, then Claude gave up. The logs showed its token request was cancelled after about 10 seconds. The trace showed about 20 database queries one after another, each 250 to 600 ms, because the Worker ran in the US while D1 and Neon are in Asia. I added a placement hint (`aws:ap-southeast-1`). Claude connected, and in `trace.png`, for a request coming from the US, the sign-in database queries take 3 to 7 ms.
- **An uncaught socket error.** The new end-to-end tests showed that closing a database connection could throw an error nobody was listening for. I added a listener in `src/db.ts`.
- **A database failure was recorded as "refused".** The log and audit row now say `error`, so real failures can be told apart from a clear "no".
- **The eval script could not register.** The server rightly refuses a `127.0.0.1` address for a web app. The script now says it is a `native` app.

## Tenant isolation

The cross-tenant suite runs in CI on every push, in three layers: through the Worker (`tests/tenancy/`), on a real Postgres with row-level security (`tests/tenancy/sql/`, `test/sql/isolation.test.ts`), and the whole Worker against that Postgres (`test/e2e/isolation.e2e.test.ts`). The end-to-end test checks that one company cannot read another's order through a tool or a resource, and that an enterprise company's order is only in its own database. Log lines name a company only by its id.

## How to run it

`npm ci`, `npm run check:architecture`, `npm run check:security`, `npm run typecheck`, `npm run test:worker`. For the SQL and end-to-end tests, start a throwaway Postgres with pgvector (`docker run -d -p 5432:5432 -e POSTGRES_PASSWORD=postgres pgvector/pgvector:pg17`, then create the databases `shared` and `enterprise`), set `DATABASE_URL` and `DATABASE_URL_ENTERPRISE` (see `.dev.vars.example`), run `node scripts/migrate-all.ts`, then `npm run test:sql` and `npm run test:e2e`. `npm run evals` needs `ANTHROPIC_API_KEY` in `.dev.vars` and costs a little; CI never runs it.

## Screenshots

- `claude.png`: claude.ai, top 5 customers with the chart.
- `chatgpt.png`: the same question in ChatGPT.
- `ci.png` and `ci-2.png`: the green CI run, including the SQL and end-to-end cross-tenant tests.
- `evals.png`: the eval results.
- `trace.png`: the trace of a `list_orders` call, with the `tool` and `db.transaction` spans.
- `logs.png`: the `tool_call` log line of that call.
- `metrics.png`: requests, errors and CPU time.

## Verification

[VERIFICATION.md](VERIFICATION.md) has all four levels of verification for this step: code checks, tests and evals, a browser run in claude.ai driven by a script, and a business oracle on my production branch (9 of 9 real cases match, and the planted wrong case is caught). Claude wrote and ran the oracle queries for me, and the file says so.

## Reflection

- **What I learned:** tests, evals and logs answer different questions. All my tests passed while the model was choosing a tool with no chart, and only the evals could show it. And a perfect score can still be wrong if the scorer is too kind.
- **What was hard and how I got past it:** Claude would not connect although every endpoint worked. I stopped guessing and read the logs and the trace, which showed the real cause: distance between the Worker and the data.
- **What I will learn next on my own:** how to set alerts on error rate and slow requests, so I hear about a problem before the client does.
