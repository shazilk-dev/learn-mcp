**Live MCP URL:** https://learn-mcp-step-14.akn-shazil-2.workers.dev/mcp (deployed 2026-12-10; answers 401 without a token)

# Step 14 notes: long-running work with MCP Tasks

## What I built

The step 13 sales server, where the sales report is now an MCP task. A client that understands Tasks gets a task handle at once and can ask for progress, answer questions and cancel. A client that does not understand Tasks gets plain tools that do the same jobs. Both sit on the step 13 Workflow.

| Piece | What it is |
| --- | --- |
| `generate_sales_report` (`src/report-tools.ts`) | Admin only. Takes `months` (1 to 36) and an optional `from_month`. Returns a task (`resultType: "task"`) to a client that declared Tasks, and a plain `report_id` to any other client. The task id is also the report id and the Workflow run id |
| `tasks/get`, `tasks/update`, `tasks/cancel` (`src/tasks.ts`) | The three Tasks methods, added to the SDK server. `get` shows `working`, `input_required`, `completed`, `failed` or `cancelled`. `update` carries the answer to a form. `cancel` ends the run |
| `confirm_report_size`, `cancel_report`, `get_report_status`, `approve_report` | The same jobs as plain tools, for clients without Tasks (ChatGPT) |
| Workflow (`src/report-workflow.ts`) | Reads the period 3 months per page, asks for confirmation when it is longer than 12 months, builds, saves, waits for approval, publishes |
| Report status screen (`widgets/src/task-status.tsx`) | Progress bar, the chart, top products and customers. It asks again by itself only while the report is running |
| Table change (`db/migrations/0017_report_tasks.sql`) | Adds `from_month`, `months`, `progress`, the new statuses `awaiting_confirmation` and `cancelled`, and one open report per company and period |

## Choices I made, and why

- **The task id is the report id and the run id.** Nothing about a task lives in the Worker's memory. Any copy of the Worker can answer `tasks/get` from the Neon row.
- **Neon is the record.** Cancel writes the Neon row first and then ends the run. Every update moves a row only from a named open status, so a cancelled report can never be published afterwards.
- **A task from another company looks like a task that never existed.** `tasks/get`, `update` and `cancel` give the same "Unknown task" for a guessed id, another company's id, and a colleague's task you may not manage.
- **Two questions use `input_required`.** More than 12 months asks the person who started it to confirm the size. Publishing asks an admin to approve, with the summary inside the question. Nobody else gets a form.
- **The wait for a size answer is a loop of one-hour windows.** After each window the run checks that the starter is still a member. If they were removed it cancels, so nothing keeps waiting for a day for someone who is gone.
- **No Tasks support is assumed.** A task is only returned to a client that declared the Tasks extension in that request. Everyone else gets the plain answer.
- **Stayed on SDK 2.4.0.** `agents` pins that version. SDK 2.5.0 has a Tasks hook, but a second copy of the SDK would cause trouble. 2.4.0 lets a server add methods, which is all this needs.
- **A new Neon project for steps 14 to 20.** The learn-mcp project is full at 10 branches, and every branch backs a live Worker, so I deleted nothing.

## How to run it

`npm ci`, `npm run typecheck`, `npm run test:worker`. With `.dev.vars` filled in: `npm run db:migrate:all`, then `npm run test:sql`. The project now uses the Cloudflare CLI `cf` and `cloudflare.config.ts` instead of Wrangler.

## Test results (10 December 2026)

| Check | Result |
| --- | --- |
| `npm run typecheck` | passed |
| Worker tests (real Workflows engine) | 246 of 246 passed |
| SQL and cross-tenant tests (real Postgres) | 121 of 121 passed in a throwaway Postgres, and the `step-14` workflow in GitHub Actions is green |
| Progress, then a form, then `tasks/update`, then completed with the report | passed (`test/tasks.test.ts`) |
| 18 months asks for confirmation, yes continues, no cancels and reads nothing | passed |
| Starter removed while the task waits in `input_required` | task is cancelled, nothing is read or published |
| An answer that arrives after the starter was removed, and a forged answer naming someone else | cancelled |
| `tasks/cancel` ends the Workflow run | passed |
| Another company's task id on `tasks/get`, `update` and `cancel` | same "Unknown task" as a made-up id, and the run is untouched |
| A client without Tasks calls `tasks/*` | refused with error -32021 |
| MCP Inspector | not tried |

## What I saw in the apps (10 December 2026)

These were real runs in real apps, by hand. I ran Claude (company Shazil Traders, shared database). My brother Abdullah ran ChatGPT (company Abdullah Enterprise, its own database).

| App | Result |
| --- | --- |
| Claude (new normal chat) | Asked for an 18-month report and was asked to confirm the size (`claude-3.png`). After yes, the report waited for approval with the totals shown (`claude.png`), was approved and showed Published (`claude-2.png`). A 6-month report was started and cancelled, and the policy question answered 10 percent with a citation (`claude-4.png`) |
| ChatGPT (custom MCP server) | Same 18-month report. It asked to confirm the size (`chatgpt-3.png`), then waited for approval (`chatgpt.png`), was approved and showed Published (`chatgpt-2.png`). The policy question gave 15 percent from its own company's rules (`chatgpt-4.png`) |

- **Tasks support.** In both apps the questions and the cancel came through the plain tools (`confirm_report_size`, `approve_report`, `cancel_report`). I did not see either app poll a task by itself. The MCP client matrix does not list Tasks for Claude or ChatGPT. I read that Claude has Tasks in new normal chats since 24 November 2026, but I could not show it in these runs. The Tasks code is tested on the server side, and the fallback tools do the same jobs.
- **Two companies, two answers.** Claude's company is limited to 10 percent, ChatGPT's company to 15 percent. Each answer comes from that company's own policy documents.

## Problems we hit

| Problem | Why | Fix |
| --- | --- | --- |
| Answers to the form were ignored. The test waited for the Workflow for 30 seconds and timed out | The SDK takes `inputResponses` out of the request params and puts them in `ctx.mcpReq.inputResponses` before my handler runs | `tasks/update` now reads `ctx.mcpReq.inputResponses` |
| A client without Tasks could call `tasks/get` | The spec asks for error -32021 in that case | Added the check and a test |
| `cf migrate` called the project a Vite app and left TODOs | The step is a Worker with a Vite build | Fixed the config by hand: `cloudflare.config.ts` with the `exports.*` helpers for the Durable Object and the Workflow |
| The Workflow test helper refused the Worker's own binding | `introspectWorkflow` needs a binding it can open | Added a test-only binding in `vitest.config.ts` |
| The removal test could not see the hourly check | The real window is one hour | The test shortens the window to one second, so the run really waits and then really checks |
| The Neon connection strings I copied were the pooled ones | Pooling was on when I copied them | The deploy used the direct host instead |
| The policy embedding hit one network timeout | Slow connection | Ran it again and it finished |

## In my words

- **What a task is.** A tool call that returns a handle instead of an answer. The client keeps asking `tasks/get`, and the server says `working`, `input_required`, `completed`, `failed` or `cancelled`.
- **What `input_required` is for.** The task stops and asks a person something. The answer comes back through `tasks/update`, and the Workflow carries on from where it waited.
- **Why the task id is the report id.** One id joins the Tasks call, the Neon row and the Workflow run, so no part of the server has to remember anything.
- **Why a removed user cancels the task.** The task can wait for hours. The person may have left the company, so the run checks the database again after each wait, and again when an answer arrives.
- **Why another company's id looks unknown.** A different error for "exists but not yours" would tell an outsider which ids are real.
- **Why there are fallback tools.** Not every client supports Tasks yet. A client that did not declare the extension gets plain tools that do the same jobs.

## Reflection

**What I learned.** A task is a promise that survives the request, so the server must keep the truth in a database and check who is allowed again every time it comes back to it.

**What was hard and how I got past it.** My test for answering the form kept timing out and the code looked right. I printed what the handler received and saw that `inputResponses` was empty, because the SDK had already moved it. Reading the SDK types showed me where it puts it.

**What I will learn next on my own.**

- How to turn on and test real Tasks support in a client once Claude or ChatGPT shows it
- How events (step 15) can tell a client about a finished task without it asking
