**Live MCP URL:** https://learn-mcp-step-10.akn-shazil.workers.dev/mcp (deployed 2026-12-08; answers 401 without a token)

**Project defence video:** I will add the link here before 13 December 2026.

# Step 10 notes: Skills over MCP

I built this step with Claude as my coding partner.

## What I built

The step 09 sales server, now handing out two skills (how-to guides for the model) as well as tools.

| Piece | What it is |
| --- | --- |
| `monthly-sales-review` skill | One shared guide for every company: pick the month, read the targets, get the numbers with `get_sales_summary` and `list_orders`, write a short review. It is a file, `src/skills/monthly-sales-review/SKILL.md`, and holds no company data |
| `company-playbook` skill | Built for each request from the signed-in company's own targets, product terms and sign-off steps |
| `update_company_playbook` tool | Admins only. Changes the playbook |
| `get_company_playbook` tool | Everyone in the company. The fallback for apps that don't load skills |

## Choices I made, and why

- **The SDK does the protocol.** `@modelcontextprotocol/server/ext/skills` declares the extension, answers `skills/list` and `skills/get`, serves `skill://` files through `resources/read` and computes digests. I decide which skills a caller gets and how they may be cached (`src/skills.ts`).
- **Private cache, kept for 0 ms.** No shared cache may hand one company's skill to another, and an edit shows at once.
- **A new table, `company_playbook`** (migration 0013), with forced row-level security. No KV cache, because a stale copy would not match the digest.
- **Admin text is data.** It only appears inside a JSON block under a heading that says it is data. It is never in the skill's name, description or steps. Line breaks and hidden characters are refused. This lowers the risk of prompt injection but cannot remove it, so every action is still checked on the server.
- **A read tool the course did not ask for**, so ChatGPT and other apps without skills can still use the playbook.

## Tools or skill?

I read every tool description again. The only procedure that spans several tools is the monthly review, and it lives in the skill. The rules that stayed in the descriptions must hold even without a skill: confirm before `create_order`, `update_company_playbook` and `update_company_settings`; preview before `remove_member`; page limits; and which screen a tool opens.

## Setup

| What | Value |
| --- | --- |
| Worker | `learn-mcp-step-10` |
| D1 | `learn-mcp-step-10-auth`, id `58bbaa56-6515-4eaa-869d-9d88cae600e5` |
| KV | `learn-mcp-step-10-settings`, id `a6a2fae13da44f9480d71c35734a592c` |
| Neon | branches `step-10` and `step-10-dev` in both projects, made from `step-09` |
| Hyperdrive | `learn-mcp-step-10` (`bb08181e19ab4dbcbfe1c191f5e83da4`) and `learn-mcp-step-10-enterprise` (`d5f55996d4074aefb2e03e8388f586ba`), caching off |
| Company on the shared tier (my account) | `CWL3NT1jfE9tqEuS0BuHC2dvjwVLYRKR` |
| Company on the enterprise tier (second account) | `tKCW6TQEA5tJaQWRhqBJGo4773vWM42A` |

Run it: `npm ci`, `npm run typecheck`, `npm run test:worker`. With `.dev.vars` filled in: `npm run db:migrate:all`, then `npm run test:sql`.

## Test results (8 and 9 December 2026)

| Check | Result |
| --- | --- |
| `npm run typecheck` | passed |
| Worker tests | 156 of 156 passed (12 new in `tests/tenancy/skills.test.ts`) |
| `wrangler deploy` | worked, 1.1 MB gzipped |
| Retrieval eval (recorded bge-m3 vectors) | ran, product codes found |
| SQL tests on the `step-10-dev` branches | all 92 passed, but across several runs: the first run stopped 6 tests at the 30 second limit and my connection to Neon dropped in later runs. The two affected files then passed completely (21 of 21 and 15 of 15) with a longer limit |
| Claude and ChatGPT | tested by hand, see below |
| MCP Inspector | not tried |

## What I saw in the apps (9 December 2026)

These were real runs in real apps, not the AI playing the user. I ran the Claude tests in my own account (the shared-tier company). The ChatGPT tests ran in my brother Abdullah's ChatGPT with the second account (the enterprise company).

| App | Result |
| --- | --- |
| Claude (claude.ai) | Loaded both skills: the chat showed "Loaded skill monthly-sales-review" and "Loaded skill company-playbook" (`claude.png`, `claude-2.png`). The review compared November with my company's target and listed its sign-off steps (`claude-3.png`). It never asked me to approve a skill |
| ChatGPT (custom MCP server) | I saw no sign that it loaded a skill. It used the tools instead and showed the second company's own target and sign-off person (`chatgpt.png`, `chatgpt-2.png`) |

The [client matrix](https://modelcontextprotocol.io/extensions/client-matrix) lists ChatGPT as "Partial" (checked 7 December 2026).

## Problems we hit

| Problem | Why | Fix |
| --- | --- | --- |
| One old test failed after adding skills | The skill files appear as a new resource template, `skill://{+path}` | The test now expects it. The address has no company in it |
| The `step-10` branches already had a tenant record | A Neon branch copies the old step's data, including step 09's enterprise company | I looked with a read-only query, then approved deleting that one row in both `step-10` databases. Step 09's branches were not touched |
| Found while testing step 11 (after the `step-10-done` tag): ChatGPT refused to load the tool list | Two playbook fields put a `\p{...}` pattern into the tool's schema, which ChatGPT can't read | Changed `.regex()` to `.refine()` in `src/playbook.ts` (the server checks the same thing), added a test, and deployed step 10 again on 9 December 2026. 157 Worker tests passed |
| The first `wrangler d1 create` failed | Cloudflare's sign-in server could not be reached | Ran it again |
| ChatGPT answered a question about a company word from general knowledge | The description of `get_company_playbook` did not say to check it for company words or approvers | I made the description say so and deployed it again |
| Database tests timed out and then showed `ETIMEDOUT` and `ECONNRESET` | My internet connection to Neon was slow and then dropped | I waited until I was online and ran those files again with a longer time limit. No code change |

## In my words

- **Tool or skill.** A tool says what the model can do. A skill says how to do a whole job with several tools. The short name and description are seen first, and the full text is loaded only when needed.
- **Where the company comes from.** Only from the verified token. The skill address is the same for everyone (`skill://company-playbook/SKILL.md`); what is behind it depends on who is asking, and row-level security backs that up.
- **Why digests matter.** A digest is a fingerprint of the file. When an admin changes a setting, the text changes, so the digest changes, and a client can ask for approval again. Claude did not ask me for approval in my test, so I don't rely on that.
- **Why quoting is not enough alone.** A model could still be fooled by text it reads. So a playbook can never grant a right: the tools check the role and company themselves.

## Reflection

**What I learned.** A server can ship know-how next to its tools, and because it knows the caller it can give each company its own guide.

**What was hard and how I got past it.** Admin text has to be shown to the model without becoming an instruction. Putting it in a JSON block, refusing line breaks and testing it with a hostile sentence got me there, together with server-side checks.

**What I will learn next on my own.**

- How to measure whether a skill really makes answers better, with a fixed set of questions
- How different apps ask the user to approve a skill
