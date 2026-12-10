**Live MCP URL:** https://learn-mcp-step-12.akn-shazil-2.workers.dev/mcp (deployed 2026-12-10; answers 401 without a token)

# Step 12 notes: background imports with Queues

I built this step with Claude as my coding partner.

## What I built

The step 11 sales server, now with bulk order imports from CSV text. The tool answers right away and the rows are written in the background.

| Piece | What it is |
| --- | --- |
| `bulk_import_orders` (`src/import-tools.ts`) | Admin only. Checks the header and size limits, records the import in Neon, puts the rows on the queue, returns an import ID |
| `get_import_status` | Read only. Rows done, rows failed with reasons, and whether it is finished. Only my own imports |
| Consumer (`src/import-consumer.ts`) | Writes one message of rows in one transaction |
| Queue and dead-letter queue | `learn-mcp-step-12-order-imports` and `learn-mcp-step-12-order-imports-dlq` |
| Tables (`db/migrations/0015_order_imports.sql`) | `imports` and `import_rows`, both with forced row-level security |

Limits: 100 KB and 500 rows per import, 50 rows per message, 5 messages per batch, 3 retries.

CSV columns: `customer,product,quantity,order_date`, and `unit_price` if wanted. `sample-orders.csv` has 6 good rows and 3 bad ones.

## Choices I made, and why

- **A queue can deliver a message twice.** Every row is stored under (company, import ID, row number), and the consumer takes a lock for the import first. A row already done is skipped, so no second order is made.
- **The same file is not imported twice.** If I send the same CSV again, I get the earlier import back.
- **The consumer checks everything again.** It checks the message's shape, which database the company uses, that the import belongs to this company and this person, and that the person is still an admin.
- **Rights are checked just before writing.** If the person was removed or demoted, the import stops and says why.
- **Bad rows are not retried.** The same text would fail the same way. Database and network problems are retried with a longer wait each time.
- **The dead-letter queue has its own consumer.** It marks those rows failed, so an import always finishes.
- **Imported orders have no `created_by`.** They are old history, so they don't use up the daily order limit. The `imports` row records who imported them.
- **A queue and not a Workflow.** The batches don't depend on each other and nothing has to wait. A Workflow (step 13) is for one job with ordered steps.

## If clients support file uploads

Today the CSV travels inside the tool call, so it passes through the model and must stay small. With MCP's File Uploads extension, the server would give the client a pre-signed upload address in R2 under an `org:<orgId>:` key. The client would send the file there directly. `bulk_import_orders` would take the file's key instead of the text, check that the key belongs to my company, and the consumer would read the rows from R2. The checks on each row would stay the same.

## Setup

| What | Value |
| --- | --- |
| Cloudflare account | my second free account (`learn-mcp-2`), as in step 11 |
| Worker | `learn-mcp-step-12` |
| D1 | `learn-mcp-step-12-auth`, id `abb8fb8e-ef9d-4e9f-9e0a-a332967fba19` |
| KV | `learn-mcp-step-12-settings`, id `f8fad533de244beeb874ce547e103873` |
| Queues | `learn-mcp-step-12-order-imports` and `...-dlq` |
| Neon | branches `step-12` and `step-12-dev` in both projects |
| Hyperdrive | `learn-mcp-step-12` (`977cc7cd85dd4311869bcc98898fd61d`) and `learn-mcp-step-12-enterprise` (`10360fabe39f4bf5a7cca4807515c70b`), caching off |
| Company used in the app tests (shared tier) | `NZfNRWrND6tlgLBpjEODYeUfhmxzSVoy` |

Run it: `npm ci`, `npm run typecheck`, `npm run test:worker`. With `.dev.vars` filled in: `npm run db:migrate:all`, then `npm run test:sql`.

## Test results (10 December 2026)

| Check | Result |
| --- | --- |
| `npm run typecheck` | passed |
| Worker tests | 203 of 203 passed |
| SQL and cross-tenant tests on the `step-12-dev` branches | passed, in groups (my connection was too slow for one run): search and cross-tenant 39 of 39, isolation 37 of 37, sales and import tests passed |
| Remove or demote the user in the middle of an import | the rest is refused (`test/imports.test.ts`) |
| The same message delivered twice | no duplicate orders (`test/imports.test.ts`) |
| `wrangler deploy` | worked |
| Dead-letter queue on the live server | not seen, only in tests |
| MCP Inspector | not tried |

## What I saw in the apps (10 December 2026)

These were real runs in real apps, by hand, not the AI playing the user. I ran the Claude test. My brother Abdullah ran the ChatGPT test.

| App | Result |
| --- | --- |
| Claude | Started the import, checked until it finished: 6 rows imported, 3 failed with reasons (`claude.png`) |
| ChatGPT (custom MCP server) | Started its own import (a new import ID) and checked it until it finished: 6 rows imported, 3 failed with reasons (`chatgpt.png`) |

At first ChatGPT got exactly the same CSV as Claude. It got Claude's import ID back, and no second copy of the orders was made. Then a new import was started for `chatgpt.png`.

## Problems we hit

| Problem | Why | Fix |
| --- | --- | --- |
| The test recorder never saw the queue messages | The queue was read from the global `env` | The queue is passed in with each request |
| 40 database tests failed | My internet was very slow. Opening a connection took up to a minute | Ran them again on a better connection, with a longer time limit for setup |
| Then 35 tests failed with "already exists" | The cut-off run left test companies in the dev database | Deleted only those test companies' rows |
| One isolation test counted 17 policies, not 15 | Step 12 added two tables | Added both tables to the isolation tests |

## In my words

- **What a queue does here.** The tool puts the rows in a line and answers at once. The same Worker takes them later, a few messages at a time.
- **Why every write must be safe to repeat.** A queue promises at least once, not exactly once. The row number is the key, so a repeat changes nothing.
- **Why the consumer checks the role again.** It runs later. The person may have been removed since they pressed import.
- **What the dead-letter queue is for.** A message that keeps failing is moved there, and its rows are marked failed instead of waiting forever.
- **Why the company comes from the envelope and never from the CSV.** A file is data from anyone. The envelope was built by my server from the verified token.

## Reflection

**What I learned.** Background work has no signed-in request behind it, so it has to check who and which company all over again.

**What was hard and how I got past it.** The database tests failed in large numbers. It was my connection, then rows left over from the cut-off run. Reading the first error instead of the whole list showed both.

**What I will learn next on my own.**

- How to watch the dead-letter queue and get told when something lands in it
- How a Workflow differs from a queue when one job has several ordered steps
