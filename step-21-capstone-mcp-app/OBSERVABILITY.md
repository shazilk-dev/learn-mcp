# When something breaks, where to look

All of this is in the Cloudflare dashboard (account 4), under **Workers & Pages → learn-mcp-step-21** (production) or **learn-mcp-step-21-staging**. Every log line is JSON, and every `mcp_request` line carries `environment`.

| Question | Where |
| --- | --- |
| Is the server up, and how often does it fail? | **Metrics**: requests, errors, CPU time, wall time. `/health` gives the environment and the version |
| What happened to one person's call? | **Observability → Events** (the logs), filtered by `requestId` |
| Why was a call slow, and where? | **Observability → Traces** |
| What is an order's clock doing? | **Workflows → learn-mcp-step-21-purchase-orders**, instance `org-<company id>-po-<order row id>` (the id is on the order row as `workflow_instance_id`) |
| Who did what, for which shop, weeks later? | The `audit_log` table in Neon (user ids or `service:order-reminders`, tool, outcome, request id) |

## The log lines

Only `src/observe.ts` writes to the console (architecture rule 7), so every line has the same shape. A request gets **one** main line: `tool_call` if a tool ran, otherwise `mcp_request`.

| `event` | When | Fields |
| --- | --- | --- |
| `tool_call` | a tool ran | `tool`, `tenant`, `userId`, `requestId`, `db`, `outcome`, `errorType` (only on a failure), `ms` |
| `mcp_request` | any other MCP request, including a refused scope (403) or an unknown tool. A missing or invalid token, or a person no longer in the shop, is refused (401) before the request is logged, so it has no line here: it shows as a 401 in **Metrics** and in the request list | `method`, `name`, `status`, `tenant`, `userId`, `requestId`, `ms`, `environment` |
| `operation` | a resource read (supplier terms, catalog) | `name`, `tenant`, `userId`, `requestId`, `db`, `outcome` (`ok`, `not_found`, `db_unavailable`), `ms` |
| `workflow_stage` | an order's clock ended | `workflow` (`order-clock`), `po`, `tenant`, `requestId` (of the `submit_order` call that started it), `outcome` |
| `problem` | something that should not happen, but did not stop the person's work | `problem`, `tenant`, `requestId`, `errorType` |

`outcome` on `tool_call` is one short code: `ok`, `refused` (a clear "no": validation, wrong role, not found, stock would go below zero), `error` (something failed), `confirmation_requested`, `confirmation_declined`, `confirmation_invalid`.

`outcome` on `workflow_stage`: `received`, `rejected`, `cancelled`, `stopped_no_decision` (a month with no approval), `stopped_no_delivery` (about two weeks after the due day), `unknown_order` (the envelope did not match the order row: nothing was done).

`problem` codes: `audit_write_failed` (the tool still answered; the line has the action and outcome), `order_clock_start_failed`, `order_clock_event_failed`, `order_clock_stop_failed` (the order is saved; only its reminders are affected, and `whats_pending` still reads the orders directly).

**Never in a log:** arguments, results, SQL, tokens, emails, names, skus, product or supplier names, notes, WhatsApp links, or an error's message (a database message can quote the values that caused it). Only the error's code or class is kept, in `errorType`. Tested in `test/observability.test.ts` ("never writes arguments, results, emails or tokens", "inventory calls log the same one line: no sku, product name, note, PO note or WhatsApp link").

Useful filters in **Events**:

- every failure: `outcome = error`
- one shop: `tenant = org:<company id>`
- follow one request: `requestId = <id>`
- slow tools: `event = tool_call` and `ms > 2000`
- clocks that stopped waiting: `event = workflow_stage` and `outcome = stopped_no_decision`

## Traces

Cloudflare records D1 and Workflow calls by itself. It does not record the Postgres queries over Hyperdrive, so the code adds spans (through `withSpan` in `observe.ts`; `trace.ts` plugs in Cloudflare's tracer):

| Span | Where |
| --- | --- |
| `tool <name>` | around every tool (`src/guard.ts`) |
| `db.transaction` | around every company transaction, connecting included (`src/db.ts`) |
| `workflow.order_clock` | around each database step of an order's clock (`src/order-workflow.ts`) |

**Into the Workflow.** Cloudflare does not carry a trace from a request into a Workflow. So `submit_order` puts its `traceId` and `spanId` in the run's parameters, and the clock's spans record them as a link. To go from a reminder back to the request that submitted the order, search traces for that id.

## Common problems

| What you see | Look at | Likely cause |
| --- | --- | --- |
| "The shop's database did not answer in time" | the `db.transaction` span's length; `errorType = db_timeout` | Neon was asleep; the next call is fast |
| Every call fails with "database unavailable" | `errorType = db_unavailable` | Hyperdrive or Neon can't be reached; check the Hyperdrive config and the Neon project |
| "Not saved: ... at the same moment" | `outcome = refused`, `errorType = ToolProblem` | Two people changed the same stock or order at once; the second one tries again |
| Claude says it is not allowed | `mcp_request` with `status = 403` | the app was connected without that scope (reconnect it), or the person's role is too low for that tool |
| Someone suddenly gets 401 | **Metrics** (401 count); their membership in the sign-in database | their token expired (the app refreshes it), or they were removed from the shop |
| No approval reminder appears | `problem = order_clock_start_failed`; the Workflow instance list | the run could not start; the order is still on `whats_pending` |
| A reminder for an order that is already done | the Workflow instance's steps | the clock reads the order after each wait, so this clears on its next look; check that the delivery was recorded against the right PO |
