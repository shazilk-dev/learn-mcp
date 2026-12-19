# Step 21 notes: Stockroom Inventory

Live server: https://learn-mcp-step-21.akn-shazil-4.workers.dev/mcp
Route: FDE Hackathon
Hours: build sessions 10 · at home 4 · total 14

I built this step with Claude. The client, Noor Traders, is a practice client: the brief was written by AI and it is not a real company. My brother Abdullah played the shop owner and confirmed the list of needs. My sister Maryam ran the demo and the acceptance tests (`CLIENT.md`).

Other files: [CLIENT.md](CLIENT.md) (discovery, proposal, price, demo, acceptance tests), [SECURITY.md](SECURITY.md), [ARCHITECTURE.md](ARCHITECTURE.md), [TESTING.md](TESTING.md), [OBSERVABILITY.md](OBSERVABILITY.md), [RELEASE.md](RELEASE.md), [TEST-PLAN.md](TEST-PLAN.md), [PLAN.md](PLAN.md).

## What I built

A stock and purchase-order assistant for a small grocery wholesaler, used inside Claude or ChatGPT. Staff ask in Roman Urdu or simple English. It shows what is running low, suggests what to order, takes a purchase order from draft to approval, gives a WhatsApp link to send it, records what arrived, and keeps a claim open when something came short.

It has 27 tools (21 for stock and orders, 6 for the company and its people), 4 screens (stock table, reorder form, purchase-order card, dashboard), 2 resources (supplier terms and the catalog), 4 ready-made prompts and 1 Workflow (the clock of each purchase order).

## Architecture

```mermaid
flowchart LR
  U["Owner, manager, staff<br/>Claude or ChatGPT"] -->|"HTTPS /mcp + OAuth token"| W
  subgraph CF["Cloudflare Worker: learn-mcp-step-21"]
    W["Sign-in (Better Auth)<br/>and /mcp"] --> T["Tenant module + guard<br/>company, user, role on every request"]
    T --> TOOLS["Tools, resources, prompts"]
    TOOLS --> S["Screens (MCP Apps, React)"]
    WF["PurchaseOrderWorkflow<br/>one clock per order"]
  end
  W --> D1[("D1: users, companies, roles")]
  TOOLS -->|"one transaction, company set"| HD["Hyperdrive, cache off"]
  HD --> N[("Neon Postgres<br/>row-level security per company")]
  TOOLS -.->|"start, wake, stop"| WF
  WF -->|"reminders"| HD
```

**The tenant boundary.** The company comes only from the verified sign-in token, chosen when the user connects. No tool, resource or prompt takes a company or user id. The role is read from the database again on every request. Every business row has an `org_id`, row-level security is forced on every business table with both `USING` and `WITH CHECK`, the Worker's database role cannot bypass it, and the company is part of every key.

**Why the Workflow is only a clock.** An approval happens in the approver's own request, where their role is checked at that moment, so the WhatsApp link comes back at once. The Workflow only watches the order afterwards: a reminder for a waiting approval, a delivery that is due or late. It reads the order row after every wait and never acts for a person.

**Stock never goes below zero.** A stock-out locks the products it touches, and the whole call is refused if any line is more than is there. A database trigger does the same as a backstop.

## What I chose and what I left out

### Core rows

| Core requirement | Where |
| --- | --- |
| Remote server, good tools | `src/*-tools.ts`, annotations and recoverable errors |
| Sign-in, many companies | Better Auth with D1 and the organization plugin: owner, manager, staff |
| Tenant isolation everywhere | Row-level security, tenant envelope on Workflow runs, cross-tenant tests in `test/sql/`, `tests/tenancy/` and `test/e2e/` |
| Business data | Neon, 3NF, migrations `db/migrations/0001` to `0006` |
| Screens in the chat | Four screens, chosen by the model from what the person asks |
| Safe against attack | `SECURITY.md`: 16 risks, each with its proof |
| Proven and observable | Worker, SQL and end-to-end tests, a 25-prompt eval, one log line per call, and [VERIFICATION.md](VERIFICATION.md): all four levels, including a browser run in claude.ai and a business oracle on production |
| Production | Staging and production, GitHub Actions, `RELEASE.md` with rollback |
| A price | `CLIENT.md` section 3 and the price section below |

### Extras (two)

| Extra | The client's need | Why something simpler is not enough | Running cost | Fallback |
| --- | --- | --- | --- | --- |
| Workflows | Approvals wait for a person. Deliveries are late or short. A claim was once missed | Each order has its own clock and waits days. A daily scan would have to rebuild all these timers in SQL | About 10 steps an order; the free plan allows 3,000 a day. $0 | `whats_pending` and `list_purchase_orders` |
| Resources and prompts | Supplier terms live in chats and memory. Staff want ready-made questions | A help text cannot be picked from the app's menu | $0 | `get_supplier_terms`, `find_products`, `whats_pending` |

### Left out, one line each

- **Company sign-in (SSO):** the brief says not needed; five people sign in with their own accounts.
- **Enterprise tier:** the brief says no own database.
- **Search by meaning:** supplier terms are short fields, not documents.
- **KV cache:** settings are read inside the same transaction; a cache adds nothing at this size.
- **Skills:** the reorder rule is a fixed calculation, better as a tested tool.
- **Durable Objects:** a draft order is a business record, so it is a row in Neon.
- **Queues:** a price list of a few hundred rows fits in one transaction.
- **Tasks:** no report here takes long.
- **Events:** client support is still rolling out, and `whats_pending` covers the need.
- **Self-serve billing:** one client is invoiced monthly; no card checkout.
- **Directory listing:** the brief says not needed.

## How to run it

```bash
npm install
# copy .dev.vars.example to .dev.vars and fill in your own values
npm run dev          # local Worker
npm run typecheck
npm run test:worker  # Worker tests
npm run test:sql     # needs Docker: a throwaway Postgres, see TESTING.md
npm run test:e2e     # needs Docker
npm run check:architecture && npm run check:security
```

Deploying, migrations, secrets and rollback are in `RELEASE.md`.

## Setting up a new shop

1. The owner opens the server's sign-in page through their AI app and signs up with their name. They become the owner of a new company.
2. The owner adds the connector (the `/mcp` URL above) in Claude: Settings, Connectors, Add custom connector.
3. Set the approval limit: "Set our approval limit to Rs 150,000."
4. Add suppliers one by one (name, WhatsApp number, payment days, return window, return terms, lead time).
5. Add products (sku, name, category, unit, reorder point, supplier price). A new product starts at 0 in stock.
6. Count the shelf once and record it, up to 100 products in one message.
7. Invite the manager and the staff. Each gets a link, signs up with the invited email, connects and picks the shop on the "Choose a company" page.
8. Later price lists: paste the CSV, check the preview, then apply.

## Client support and fallbacks

| Client | Status |
| --- | --- |
| claude.ai and Claude Desktop | Tools, the four screens, the prompts menu and resources tested |
| ChatGPT (web) | Tools and screens tested by Abdullah. I did not test the menu prompts or resources there; the same data comes from tools |
| Claude Android app | **Not tested.** My phone has no Claude app and no space to install it. The screens were built for a 360 px width and checked at that width in a browser |

Every screen also has a text answer, so a client without screens still works. Every confirmation also works in two calls (a token and a word the person types) for a client without forms.

## Evaluation and test results

### Who tested what

| Client | Who ran it | Company | What was run | Result |
| --- | --- | --- | --- | --- |
| claude.ai | Me | Noor Traders (demo), owner, plus the staff account for the role checks | `TEST-PLAN.md` sections A to D: the 25 prompts, 12 for the other tools, 8 for buttons, menu, resource and roles | All passed, except the two problems 1 and 2 below |
| Claude Desktop | Me | Noor Traders (demo) | The 25 prompts again | All passed |
| ChatGPT (web) | Abdullah | Karachi Kiryana (demo), owner | The 25 prompts with that shop's products, plus two checks | All passed |
| Claude on a laptop | Maryam | Noor Traders (demo), manager | Demo and five acceptance tests (`CLIENT.md`) | Four passed the first time. One failed in part and passed on the second run |

I did not write the tool name for each prompt in a table while testing by hand. The per-prompt record is the automated eval.

### Automated eval of tool choice (Claude Haiku, no server calls)

The 25 prompts of `evals/cases.ts` against the saved tool contract. At least 22 must pass. The full tables, with the tool and screen for every prompt, are in `evals/results-*.md`.

| Date | Passed | Misses |
| --- | --- | --- |
| 2026-12-13 | 24 of 25 | 17 |
| 2026-12-15, before the draft fix | 23 of 25 | 16 and 17: the model looks at the order first |
| 2026-12-15, after the draft fix | 25 of 25 | none |
| 2026-12-16, after the last two fixes | 25 of 25 | none |

The eval spend so far is $0.418 of a $0.90 budget.

### Problems the tests found

1. **"What should we order..?" was answered with dinner ideas.** I changed the server instructions and the `suggest_reorder` description to say an order is always a purchase order. The bare sentence is still read as food, because it has no shop words in it. "What should we order for the shop's stock?" works.
2. **A draft order was counted as "on order".** The answer said low items were already ordered when nobody had sent them. `on_order` now counts only sent orders and `in_draft` counts drafts.
3. **A draft held 56 instead of 28.** `add_to_order` adds on top of a line that is already there. My best guess is that the model and the reorder form both added. The answer now shows what the draft holds after the add, and the descriptions say not to add the form's items again. I have not tried the form again in a real chat after this fix.
4. **A message with one bad line was saved in part.** The model held back 400 bags of rice and saved the sugar. The tool description now says to send every line in one call, or save nothing and ask. Maryam sent the same message again and nothing was saved.

### Rollback practice (staging, 2026-12-14)

1. Live before: `71540250-ba71-453d-9c63-50e571540df4`.
2. Deployed `d728c679-0653-4bf5-9476-02c39952872c`; `/health` showed it.
3. Put the old version back at 100 percent with `cf workers deployments create` (deployment `c7135396-0792-4176-8f34-46012f639197`).
4. `npm run smoke` with the old version id: 7 of 7 passed.

Production now runs `928a2ec4-1602-406f-8cbe-ffc96026f21a` (smoke 7 of 7).

## Known limits

- There is no figure for today's sales. Maryam asked for it.
- A manager can approve an order they submitted themselves. The brief asks only for a manager or owner to approve.
- No tool closes a shortage claim. It stays in "what is pending".
- A unit is what the product says. Asking for 10 cartons of a product counted in pieces adds 10 pieces; the answer says so.
- No tool loads many products at once, and no tool renames a company. A new company is named after the person who signed up.
- There is no rate limit.
- A model can still drop a line before it calls a tool. The server's "all or nothing" covers what it is sent.
- WhatsApp is a link a person taps. Nothing is sent by itself.
- Claude Free allows one custom connector and has usage limits.
- The phone is not tested.

## Three-minute demo

| Time | Say | Show |
| --- | --- | --- |
| 0:00 | "A shop keeps stock in a register and runs out of cooking oil. This is its assistant." | "Which items are running low?" and the stock table |
| 0:35 | "It works out what to order." | "Is hafte kya mangwana hai?" and the reorder form, then **Add to order** |
| 1:10 | "Nothing goes to a supplier until a person approves." | Send the draft for approval, approve it in the card, show the WhatsApp button |
| 1:55 | "A short delivery opens a claim before the deadline passes." | "The delivery came 2 short", then "Kya pending hai?" |
| 2:30 | "Each shop sees only its own data." | "How much TEA-KK-475 do we have?": not found |
| 2:45 | "Rs 3,500 a month, on the free Claude app." | The dashboard |

## Price

Rs 10,000 once for setup and Rs 3,500 a month for up to 5 users and 500 products. The AI app is Rs 0 on Claude Free. One shop fits the free plans of Cloudflare and Neon. As a product for about 20 shops I estimate $10 to $15 a month in total, about Rs 140 to Rs 210 a shop; I plan with Rs 300. The price is inside the shop's Rs 3,000 to Rs 5,000 budget, and one day without cooking oil costs more than the fee. The full working is in `CLIENT.md`.

## Required reading: the service I would sell first

**The service:** stock and purchase-order follow-up for small grocery wholesalers. I would sell the finished job, not the software: each order goes from "this is running low" to approved, sent to the supplier and checked on delivery, and anything short or damaged is written up before the supplier's claim deadline.

**To whom:** a wholesaler in my own city with a few staff, orders on WhatsApp and a paper register, reached through people I already know. One shop first, as a one-month pilot with a fixed price.

**Price per result:** a result counts only when the delivery is checked against the order and any claim is written up in time. I would charge Rs 3,500 a month, which includes 25 such orders, and Rs 120 for each order after that. If I miss a claim deadline through my own mistake, that month's fee for the order is returned and I credit it on the next bill. The assistant does the routine work, and I check the claims and answer for errors. My own time is the real cost, so I would measure it in the pilot before I offer the price to a second shop. (The subscription in `CLIENT.md` is the simpler offer for the same shop; this is how I would sell it as a service.)

## Reflection

- **What I learned:** a real person finds things the tests do not. Maryam's chat showed a doubled order and a half-saved message that every automated test had passed.
- **What was hard, and how I got past it:** knowing what the model would do with my tools. I read the real chats, checked the database, changed the tool descriptions and answers, and ran the eval and the tests again.
- **What I will learn next on my own:** I will go through this code step by step until I can follow one tool call and one tenant-isolation rule without help.
