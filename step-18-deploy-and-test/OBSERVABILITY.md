# When something breaks, where to look

All of this is in the Cloudflare dashboard, under **Workers & Pages → learn-mcp-step-18** (production, my third account) or **learn-mcp-step-18-staging** (staging, my fourth). Every `mcp_request` line carries `environment`, so the two never get mixed up.

| Question | Where |
| --- | --- |
| Is the server up, and how often does it fail? | **Metrics**: requests, errors, CPU time, wall time |
| What happened to one user's call? | **Observability → Events** (the logs) |
| Why was a call slow, and where? | **Observability → Traces** |
| Who did what, for which company, weeks later? | The `audit_log` table in that company's Neon database |

## The log lines

Every line is JSON with an `event` field. A request gets **one** main line: `tool_call` if a tool ran, otherwise `mcp_request`.

| `event` | When | Main fields |
| --- | --- | --- |
| `tool_call` | a tool ran | `tool`, `tenant`, `userId`, `requestId`, `db`, `outcome`, `errorType`, `ms` |
| `mcp_request` | any other MCP request, including a refused scope or an unknown tool | `method`, `name`, `status`, `tenant`, `userId`, `requestId`, `ms` |
| `operation` | a resource, skill, task or event method, or extra detail inside a tool | `name`, `outcome` |
| `queue_message` | a queue consumer finished a message | `queue`, `outcome`, `attempts`, `ms` |
| `workflow_stage` | a report run reached a stage | `reportId`, `outcome` |
| `problem` | something that should not happen | `problem`, `errorType` |

`outcome` is a short code: `ok`, `refused` (a clear "no"), `error` (something failed), `rate_limited`, `confirmation_requested`, `confirmation_declined`, `confirmation_invalid`, `stopped_no_authority`.

**Never in a log:** arguments, results, SQL, tokens, emails, names, or an error's message (a database message can quote the values that caused it). Only the error's code or class is kept, in `errorType`.

Useful filters in **Events**:

- every failure: `outcome = error`
- one company: `tenant = org:<company id>`
- follow one request: `requestId = <id>`
- slow tools: `event = tool_call` and `ms > 2000`

## Traces

Cloudflare records KV, D1, Durable Object and queue calls by itself. It does not record the Postgres queries over Hyperdrive, so the code adds spans:

| Span | Where |
| --- | --- |
| `tool <name>` | around every tool |
| `db.transaction` | around every company transaction, connecting included |
| `queue.send ...` / `queue.consume ...` | both ends of both queues |
| `workflow.create`, `workflow.send_event`, `workflow.terminate`, `workflow.sales_report` | the report run |
| `webhook.post` | each event delivery (never the URL) |

**Across a queue.** Cloudflare does not carry a trace from a producer to a consumer. So the message (and the Workflow's parameters) carries the sender's `traceId` and `spanId`, and the consumer's span records them as `link.trace_id` and `link.span_id`. To go from the later work back to the request that caused it, search traces for that id.

## Common problems

| What you see | Look at | Likely cause |
| --- | --- | --- |
| "The sales database did not answer in time" | the `db.transaction` span's length; `errorType = db_timeout` | Neon was asleep; the next call is fast |
| Every call for one company fails | `problem = routing_unavailable` | its database cannot be reached, or its `tenants` row is wrong |
| An import never finishes | `queue_message` for that `importId`: `retry_...` or `gave_up_...` | database errors; after 3 retries the rows are marked failed |
| A report says it is waiting for days | `workflow_stage` for that `reportId` | it waits for an admin's approval (7 days) |
| Claude says it is not allowed | `mcp_request` with `status = 403` | the app was connected without that scope: reconnect it |
| A webhook receives nothing | `queue_message` with `outcome = retry_webhook` or `gave_up` | the receiver answers with an error |
