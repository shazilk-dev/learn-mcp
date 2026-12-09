**Live MCP URL:** https://learn-mcp-step-11.akn-shazil-2.workers.dev/mcp (deployed 2026-12-09; answers 401 without a token)

# Step 11 notes: per-user state with Durable Objects

I built this step with Claude as my coding partner.

## What I built

The step 10 sales server, now with a draft order that survives between messages and an exact write limit for each user. Both live in one Durable Object per user, called `UserState`.

| Piece | What it is |
| --- | --- |
| `UserState` (`src/user-state.ts`) | One object per company and user. Holds the draft order and the times of recent writes |
| `add_to_draft` | Sets the customer and adds products. Quantities are added up |
| `view_draft` | Read only. Shows names, today's prices, the total and when the draft expires |
| `clear_draft` | Throws the draft away, or removes one product |
| `submit_draft` | Saves the draft as a real order in Neon, then empties it |
| Write limit (`src/rate-limit.ts`) | 20 write calls per user per minute, checked before every writing tool |
| Alarm | Deletes a draft that nobody touched for 24 hours |

## Choices I made, and why

- **The name of the object comes only from the verified token** (`org:<orgId>:user:<userId>`). No tool takes a company or user id, so one person can't open another person's draft.
- **The limit is checked in one place.** `limitWrites` wraps every tool that is not read only, so a new writing tool gets the limit without anyone remembering to add it. If the object can't be reached, the write is refused.
- **A sliding window.** It counts the writes in the last 60 seconds. A refused call is not counted. The error says how many seconds to wait.
- **No `await` between reading and writing the count.** The object uses synchronous storage, so two calls can't both read the same old number.
- **A draft can become only one order.** Submitting first seals the draft. The order stores the draft's id, a lock and a unique index in Neon (migration 0014) stop a second copy, and the draft is cleared only after the order is saved. If the connection drops, calling `submit_draft` again finds the saved order.
- **Why not McpAgent.** McpAgent keeps one Durable Object per MCP session. My `/mcp` handler stays stateless, and the object belongs to a person, so the same draft is there in a new chat.
- **Why not KV or the rate limit binding.** KV can show an old value for a while, and the binding's counts are approximate. The limit here has to be exact.

## Setup

| What | Value |
| --- | --- |
| Cloudflare account | a second free account (`learn-mcp-2`). My first account had no room for two more Hyperdrive configs |
| Worker | `learn-mcp-step-11` |
| D1 | `learn-mcp-step-11-auth`, id `304453f4-a892-4b52-a95f-281aad2c13e8` |
| KV | `learn-mcp-step-11-settings`, id `b8cba27f41314bfea9dbf54e438d1d78` |
| Durable Object | binding `USER_STATE`, class `UserState`, migration `v1` (SQLite) |
| Neon | branches `step-11` and `step-11-dev` in both projects, made from `step-10` |
| Hyperdrive | `learn-mcp-step-11` (`0fea929d827449e4ae30b1a9647d19dc`) and `learn-mcp-step-11-enterprise` (`e55254a04ef7411cb0262f55374ddb87`), caching off |
| Company on the shared tier | `pPy6ScHjHCKkiPxQE0N5uDnC1TtfqXgC` |
| Company on the enterprise tier | `OCU4MTMvh46zfyo0qxqeQIawwCGttpdf` |

Steps 1 to 10 stay in my first account. To deploy one of them again, set `CLOUDFLARE_ACCOUNT_ID` to that account first.

Run it: `npm ci`, `npm run typecheck`, `npm run test:worker`. With `.dev.vars` filled in: `npm run db:migrate:all`, then `npm run test:sql`.

## Test results (9 December 2026)

| Check | Result |
| --- | --- |
| `npm run typecheck` | passed |
| Worker tests | 184 of 184 passed |
| SQL and cross-tenant tests on the `step-11-dev` branches | 95 of 95 passed |
| 25 write calls at the same moment | exactly 20 passed (`test/user-state.test.ts` and `test/drafts.test.ts`) |
| Two companies, same user id | two different objects (`test/user-state.test.ts`) |
| `wrangler deploy` | worked |
| MCP Inspector | not tried |

## What I saw in the apps (9 December 2026)

These were real runs in real apps, by hand, not the AI playing the user. I ran the Claude tests. My brother Abdullah ran the ChatGPT tests. The two apps were signed in to two different companies. Each one got order `SO-0210` for its own company, because every company has its own order numbers.

| App | Result |
| --- | --- |
| Claude | Built a draft over three messages (`claude.png`), showed it and submitted it as SO-0210 (`claude-2.png`). A burst of `clear_draft` calls hit the limit, and the screenshot shows the exact "Rate limit reached" message (`claude-3.png`) |
| ChatGPT (custom MCP server) | Built the draft over several messages (`chatgpt.png`, `chatgpt-2.png`), asked him to confirm and submitted it (`chatgpt-3.png`). Call 21 got the exact "Rate limit reached" message (`chatgpt-4.png`) |

My first limit test in Claude asked for 25 `add_to_draft` calls "in parallel" and all 25 passed. Claude ran them slowly enough that old calls left the 60 second window. A faster tool call showed the limit. ChatGPT refused to send 25 calls at once, and did it one after another when the message explained that it was my own test server.

## Problems we hit

| Problem | Why | Fix |
| --- | --- | --- |
| No room for two more Hyperdrive configs | The free plan allows 10 per account | Used a second free account, so the older steps stay live |
| An old tenancy test failed | The same test admin now made more than 20 writes in a minute, so the new limit worked | The test resets that user's counter before each case |
| Claude could not finish connecting | The server was called a few seconds after the secret was set. An older copy without the secret made the sign-in signing key, which could not be read later | Deleted that one key row in the step 11 sign-in database. A new one was made. Next time: wait before calling the sign-in pages |
| The new `step-11` branches had an old tenant record | A Neon branch copies the earlier step's data | Removed that row in step 11 only, then set up my two companies |
| ChatGPT connected but showed no tools | Two playbook fields from step 10 put a `\p{...}` pattern into the tool's schema. ChatGPT can't read it and threw away the whole list. Claude accepted it | The browser's Network tab showed the real error. I changed `.regex()` to `.refine()`, which checks the same thing on the server but keeps the pattern out of the schema. Added a test, and fixed and deployed step 10 too |

## In my words

- **What a Durable Object is.** A small server object with a name and its own storage. All calls for one name go to the same object, which works through them one at a time.
- **Why the name matters.** The name decides whose data you get. So it is built from the verified company and user, never from anything the model types.
- **Why the count is exact.** Reading the list, checking it and writing it happens with nothing in between, so 25 calls at once still give exactly 20.
- **What the alarm does.** The object can go to sleep when nobody calls it. Its storage stays. The alarm wakes it after 24 hours to delete an old draft.
- **Why orders stay in Neon.** A draft is short-lived and belongs to one person. An order is a business record that reports and other people need, protected by row-level security.

## Reflection

**What I learned.** A stateless server can still remember things, as long as the memory has a clear owner and a name that the user can't choose.

**What was hard and how I got past it.** ChatGPT showed no tools and no useful message. Reinstalling and changing accounts did nothing. The browser's Network tab showed the real error with the tool's name, and then the fix was a few lines.

**What I will learn next on my own.**

- How to check every tool schema against what different apps accept, before I deploy
- How Durable Object alarms behave when they fail and retry
