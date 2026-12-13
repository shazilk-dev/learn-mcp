https://learn-mcp-step-20.akn-shazil-4.workers.dev/mcp

# Step 20 notes: billing and distribution

Date built: 13 December 2026. The Worker is `learn-mcp-step-20` on my fourth Cloudflare account, with its own D1, KV, queues, Workflow and two Hyperdrive configs. The data is on Neon branch `step-20`, in my project for steps 14 to 20 and in its enterprise project. Payments are in a Stripe **test mode** sandbox. No real money moves.

## What I built

Stockroom now charges its customers. I built it with Claude as my coding partner.

| Plan | Price a month | Tool calls | Year-end reports | Imported rows |
| --- | --- | --- | --- | --- |
| Free | $0 | 30 | 0 | 0 |
| Pro | $29 | 2,000 | 10 | 2,000 |
| Team | $99 | 10,000 | 50 | 20,000 |

- **Plans in Neon** (migration `0020`), with forced row-level security.
- **A usage counter per company** in a Durable Object named `org:<orgId>:usage`.
- **A plan check on every tool call**, and again before queued work (the report Workflow and the import consumer).
- **`get_my_plan`** with a screen, and **`upgrade_plan`** for admins.
- **My own upgrade page**, which sends an admin to Stripe Checkout, or to Stripe's portal if the company already pays.
- **A webhook** that is the only thing that can change a plan.
- **A question before costly work**: a job that takes a tenth or more of a month's limit must be confirmed.
- **`DISTRIBUTION.md`**, `/privacy` and `/terms` for a directory listing.

## How it works (in my words)

1. A tool is called. The server takes the company from the sign-in token, reads its plan and asks the company's counter for one call.
2. If the month is used up, the tool does not run. The answer says so and gives an admin a link.
3. The link opens my page, not Stripe. I sign in there, and the page checks I am the same person and still an admin.
4. The server creates the Checkout session and writes down which company it is for.
5. Stripe calls my webhook. I check the signature, look the company up from my own record, read the subscription again from Stripe, and change the plan.

## Decisions I made

- **The company never comes from Stripe's metadata.** It comes from the session I recorded.
- **A Durable Object for counting**, because twenty calls at once must not pass the limit. KV can be a minute old.
- **The link goes to my own page**, so nobody can send me a payment link for their company.
- **The price is not in the code.** Stripe prices are found by a lookup key.
- **Billing lives in the shared database for every company**, also the enterprise one. It is Stockroom's record of its customers, and the webhook has one place to look. So the enterprise company's billing audit rows are there too.
- **A switch, `UPGRADE_LINKS`**, because a ChatGPT directory listing may not sell subscriptions. Off means limits stay and links go.

## Tenant isolation

Plans and usage are per company. In the apps, my company used all 30 free calls, then my brother's company still had its own 30. At the end my company was Free again (I cancelled) while his was Team. A test sends a payment event whose metadata names another company, and only the company I recorded changes.

## Evidence

**Tests:** 412 Worker tests, 167 SQL tests and 5 end-to-end cross-company tests passed (SQL and end-to-end on a throwaway Postgres with pgvector). The architecture and security checks passed. The billing tests cover a member who tries to upgrade, a forged webhook, a repeated event, an older event, twenty calls at once, and a cancelled plan with work still queued.

**Client tests**, 13 December 2026. I ran claude.ai with my company (shared database). My brother Abdullah ran ChatGPT with his (its own database). I checked the results against the audit log and the billing tables.

| What | claude.ai | ChatGPT |
| --- | --- | --- |
| 30 calls work, the next is refused | Yes | Yes |
| Upgrade with Stripe's test card | Free to Pro | Free to Team |
| `get_my_plan` shows the new plan and its screen | Yes | Yes |
| Report on the Free plan is refused | not tried | Yes |
| A report on Pro asks me to confirm first | Yes | not tried |
| Cancel in Stripe's portal, plan goes back to Free | Yes | not tried |
| Asking for `upgrade_plan` by name | A pop-up asking to open the page (URL mode) | A "continue" button that opens the page (link fallback) |

The payments above went through the link given in the answer. In the last test the audit log shows `confirmation_requested` for claude.ai (the server asked the app to open the page) and `ok` for ChatGPT (the server answered with the link). I did not pay again in that last test.

## Problems found

- **"Continue to Stripe" said "Not allowed".** My page sent `Referrer-Policy: no-referrer`. A browser then sends `Origin: null` on a form, and my own origin check refused it. My test had set the header by hand, so it never saw this. I changed the policy to `same-origin`, checked both in a real headless browser, added a test and deployed again.
- **The apps did not call `upgrade_plan` on their own.** The refusal message and `get_my_plan` already give the link, and both apps used that. When we asked for the tool by name, both ran it. I kept the link in the refusal, because it works in every app.
- **ChatGPT said "9 successful calls" before the refusal.** That was only its last turn. The audit log shows 29 successful calls and one refused report, which is 30.

## What is not done

I did not submit to any directory. `DISTRIBUTION.md` lists what is missing: an icon, directory screenshots, a user documentation page, a demo video and identity checks.

## How to run it

`npm ci`, `npm run check:architecture`, `npm run check:security`, `npm run typecheck`, `npm run test:worker`. SQL and end-to-end tests need a throwaway Postgres with pgvector (see `.dev.vars.example`). `npm run stripe:setup` creates the two test prices.

## Screenshots

- `claude.png`: claude.ai, the free limit reached.
- `claude-2.png`: claude.ai, `get_my_plan` after the upgrade to Pro.
- `claude-3.png`: claude.ai, the URL-mode request from `upgrade_plan` ("wants to open a URL").
- `chatgpt.png`: ChatGPT, the free limit reached.
- `chatgpt-2.png`: ChatGPT, the plan after the upgrade to Team.

## Reflection

- **What I learned:** a limit is only real if the server checks it, and a payment is only real when a signed webhook says so.
- **What was hard and how I got past it:** my upgrade page refused its own button although all tests passed. I read the exact message, found the header that caused it, proved it in a real browser and fixed it.
- **What I will learn next on my own:** how to move Stripe from test mode to live safely: keys, webhooks, refunds and failed payments.
