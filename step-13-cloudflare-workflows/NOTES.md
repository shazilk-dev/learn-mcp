**Live MCP URL:** https://learn-mcp-step-13.akn-shazil-2.workers.dev/mcp (deployed 2026-12-10; answers 401 without a token)

# Step 13 notes: durable sales reports with Workflows

I built this step with Claude as my coding partner.

## What I built

The step 12 sales server, now with a year-end sales report that runs as a Cloudflare Workflow. The tool answers right away, the report is built in the background, and it is published only after an admin approves it.

| Piece | What it is |
| --- | --- |
| `start_sales_report` (`src/report-tools.ts`) | Admin only. Records the report in Neon, starts the run, returns the report ID. The same year again while one is open returns that one |
| `get_report_status` | Read only. Status, current step, reason if it stopped, and the summary. Before publishing only admins see the summary |
| `approve_report` | Admin only. Sends the approval event to the waiting run |
| Workflow (`src/report-workflow.ts`) | check the request, read Q1 to Q4, build, save, wait for approval (7 days), publish |
| Table (`db/migrations/0016_sales_reports.sql`) | `sales_reports`, with forced row-level security. The Worker cannot delete from it |

## Choices I made, and why

- **One step per quarter.** A finished step is saved, so a crash in Q3 does not read Q1 and Q2 again.
- **Every step is safe to run twice.** The reads only read. Each update names the status it moves from, so a second run changes nothing.
- **The report ID is also the run ID.** One ID connects the row in Neon and the run in Cloudflare.
- **Neon is the record, not Cloudflare.** On the free plan a finished run is kept for only 3 days.
- **Only one open report per company and year.** A repeated start does not make a second run.
- **No role in the run's parameters.** The envelope has the company, the user and the request. The role is read from the database when it is needed.
- **Rights are checked again just before publishing.** The approver must still be an admin and the starter still a member. If not, the report is refused.

## How to run it

`npm ci`, `npm run typecheck`, `npm run test:worker`. With `.dev.vars` filled in: `npm run db:migrate:all`, then `npm run test:sql`.

## Test results (10 December 2026)

| Check | Result |
| --- | --- |
| `npm run typecheck` | passed |
| Worker tests | 217 of 217 passed |
| SQL and cross-tenant tests (real Postgres) | passed in [GitHub Actions](https://github.com/shazilk-dev/learn-mcp/actions/runs/48591607501) on commit `b0cd41b`. Not run on my PC (no free Neon branch for `step-13-dev`) |
| Retrieval evals in the same run | passed |
| A failed step is retried | passed in `test/reports.test.ts` (Q2 fails once, finished quarters are not read again) |
| Approver demoted between approval and publish | not published (`test/reports.test.ts`) |
| Another company's report ID | finds nothing, sends no event (`test/reports.test.ts`) |
| `wrangler deploy` | worked on the second try |
| Live runs in the Cloudflare account | 2 runs, both completed |
| Retry, demotion and expiry on the live server | not tried, only in tests |
| MCP Inspector | not tried |

## What I saw in the apps (10 December 2026)

These were real runs in real apps, by hand, not the AI playing the user.

| App | Result |
| --- | --- |
| Claude | Started the 2026 report, saw it waiting for approval (192 orders, 3,452,130 PKR), approved it, and checked that it was published (`claude.png`, `claude-2.png`) |
| ChatGPT (custom MCP server) | Started the 2025 report, saw it waiting for approval (17 orders, 240,460 PKR) (`chatgpt.png`), approved it and checked that it was published (`chatgpt-2.png`) |

## Problems we hit

| Problem | Why | Fix |
| --- | --- | --- |
| The migration stopped: `0011_policy_search.sql was changed after it ran` | Same text, different line endings (LF and CRLF). The database stores a fingerprint of the exact bytes | Copied step 12's file over it |
| The first deploy failed with "This Worker does not exist" after the upload | Not known. It was a Cloudflare API error on a new Worker | Ran the deploy again and it worked |

## In my words

- **What durable means here.** Each finished step is saved. After a crash or a new deploy the run starts from the top, but finished steps give back their saved result and are not run again.
- **Why database work is inside `step.do`.** Code outside a step can run again on every replay.
- **How it waits.** `step.waitForEvent` puts the run to sleep until the approval arrives, or 7 days pass. It uses no CPU while it waits.
- **Why a Workflow and not a queue.** This is one job with steps in order, a wait for a person and a status to check. A queue is for many separate pieces of work.
- **Why the company check comes first.** The report is looked up under row-level security before any event is sent, so another company's ID finds nothing.

## Reflection

**What I learned.** A job that waits for a person can finish much later than it started, so the rights have to be checked again at the end.

**What was hard and how I got past it.** The migration refused a file that looked the same as before. Comparing the two files byte by byte showed only the line endings were different.

**What I will learn next on my own.**

- How to make line endings the same on every machine with `.gitattributes`
- How MCP Tasks can sit on top of this Workflow in step 14
