https://learn-mcp-step-21.akn-shazil-4.workers.dev/mcp

# Step 21 notes: Stockroom Inventory

I built this step with Claude. The brief for the client, Noor Traders, was written by AI as a practice client. My brother Abdullah played the shop owner and confirmed the list of needs. This file covers the client tests (Phase 8). The rest of the handover is added in the next phases.

## Who tested what

| Client | Who ran it | Company | What was run | Result |
| --- | --- | --- | --- | --- |
| claude.ai | Me | Noor Traders (demo), owner, plus the staff account for the role checks | The 25 eval prompts, 12 extra prompts for the tools they miss, and 8 checks for the buttons, the menu, the resource and the roles (`TEST-PLAN.md` sections A to D) | All passed, except the two attempts below |
| Claude Desktop | Me | Noor Traders (demo) | The 25 prompts again (section E) | All passed |
| ChatGPT (web) | Abdullah | Karachi Kiryana (demo), owner | The 25 prompts with Karachi Kiryana's own products, plus two checks (section F) | All passed |
| Claude Android app | Nobody | none | not run | My phone has no Claude app and no space to install it. I did not test it, so I make no claim about how the screens look on a phone. They were built for a 360 px width and checked at that width in a browser |

I did not write down the tool name for each prompt in a table while testing. What I have is the screenshots and my own result for each section. The per-prompt tool choice, with the expected tool and screen for all 25 prompts, is in the automated eval below.

## Automated eval of tool choice (Claude Haiku, no server calls)

The 25 prompts of `evals/cases.ts` against the saved tool contract. At least 22 must pass.

| Date | Passed | Misses |
| --- | --- | --- |
| 2026-12-13 | 24 of 25 | 17 |
| 2026-12-15 (before the draft fix) | 23 of 25 | 16 and 17: the model looks at the order first, then records the delivery |
| 2026-12-15 (after the draft fix) | 25 of 25 | none |

The full tables, with the tool called and the screen for every prompt, are in `evals/results-*.md`. The cost so far is $0.412 of the $0.90 budget (`evals/spend.json`).

## Problems the tests found

1. **"What should we order..?" was answered with dinner ideas.** In claude.ai, the bare sentence was read as food, twice. I changed the server instructions and the `suggest_reorder` description to say that in this app an order is always a purchase order for the shop, and deployed it (production `5d2f64e5`). The bare sentence is still read as food, because with no shop words in it the model has nothing to go on. `What should we order for the shop's stock?` calls `suggest_reorder` and opens the reorder form. I count this as a known limit, not a fix. Staff who pick the "Hafte ka order" prompt from the menu, or say "stock", get the right tool.
2. **A draft order was counted as "on order".** Reading the answers from claude.ai, I saw "Garam Masala: 24 on order" where the 24 were in PO-0004, a draft nobody had sent, and the answer said the low items were already ordered. The shop would have waited for a delivery that was never asked for. `on_order` now counts only sent orders, a new `in_draft` field counts drafts, and the stock table, the reorder form and the text say "in a draft, not sent". The suggested quantity still subtracts drafts, so pressing **Add to order** never doubles a line already in a draft. One SQL test now checks this (a draft shows as not sent, then as ordered once it is submitted). Deployed to production `ab12e4e3` on 2026-12-15.
3. **The rest of the prompts passed.** No other bug was found in the client tests.

## Screenshots

| File | Shows |
| --- | --- |
| `claude.png` | stock table after the draft fix: oil shows "+100 on order" and "111 in a draft, not sent" |
| `claude-2.png` | reorder form, "Is hafte kya mangwana hai?" |
| `claude-3.png` | purchase-order card with the WhatsApp button |
| `claude-4.png` | dashboard, "Dukaan kaisi chal rahi hai?" |
| `chatgpt.png` | stock table in ChatGPT (Karachi Kiryana) |
| `chatgpt-2.png` | order card with Approve and Reject, and the typed confirmation |
| `chatgpt-3.png` | dashboard in ChatGPT. All figures and products are Karachi Kiryana's. In its written answer below the screen, ChatGPT calls the shop "Shazil Traders". The server sends no company name with the dashboard, and I did not find where that name came from |
