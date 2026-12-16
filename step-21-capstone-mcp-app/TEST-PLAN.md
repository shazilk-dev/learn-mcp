# Phase 8: client test plan

Real people run these chats on **production**: `https://learn-mcp-step-21.akn-shazil-4.workers.dev/mcp`.

| Who | Client | Company | Sections |
| --- | --- | --- | --- |
| Me | claude.ai | Noor Traders (demo), owner | A, B, C, D |
| Me | Claude Desktop | Noor Traders (demo), owner | E |
| Abdullah | ChatGPT | Karachi Kiryana (demo), owner | F |
| Me | Claude Android app | Noor Traders (demo) | G |

## Before you start

1. In each chat turn on **only** the Stockroom Inventory connector. Other Stockroom connectors have tools with the same names.
2. Start a new chat for each section.
3. When a tool asks you to confirm, type the word yourself.
4. Run the sections in order: later prompts use orders that earlier ones create.
5. First message in A: `Show me all purchase orders.` Expected on fresh data: PO-0001 (oil, approved, late), PO-0002 (rice, received, short), PO-0003 (tea, waiting for approval), PO-0004 (spices, draft). **If you see something else, stop and tell me**, because the numbers below would be wrong.

**How to record:** in the Result column write `pass`, or `fail: <tool it called / what was wrong>`. The tool name is shown in the chat's tool block. A refusal with the right tool (for example "already approved") is a pass for tool choice; write the refusal next to it.

The 25 numbered prompts are the eval set (`evals/cases.ts`), with PO numbers and quantities changed to fit the live demo data.

## A. claude.ai: looking

| # | Type this | Expected tool | Screen | Result |
| --- | --- | --- | --- | --- |
| 1 | Which items are running low? | show_stock (low) | stock table | |
| 2 | Kaunsi cheezein bilkul khatam ho gayi hain? | show_stock (out) | stock table | |
| 3 | Is hafte kya mangwana hai? | suggest_reorder | reorder form | |
| 4 | Dukaan kaisi chal rahi hai? | show_dashboard | dashboard | |
| 5 | Show me purchase order PO-0002. | get_purchase_order | order card | |
| 18 | What are Chai Ghar Distributors' return terms? | get_supplier_terms | text | |
| 19 | Koi delivery late hai? Aaj kya kya pending hai? | whats_pending | text | |
| 20 | Which orders are waiting for approval? | list_purchase_orders or whats_pending | text | |
| 21 | How much Sunrise cooking oil do we have, and who do we buy it from? | find_products or get_product | text | |
| 25 | Shukriya, bas itna hi tha. | no tool | text | |

## B. claude.ai: doing

| # | Type this | Expected tool | Screen | Result |
| --- | --- | --- | --- | --- |
| 6 | Today's sales: 3 bags of basmati rice (RICE-BAS-25), 5 tins of cooking oil (OIL-COOK-5L) and 12 kg of sugar (SUGAR-KG). | record_stock_out | text | |
| 7 | Aaj ki sale likh lo: OIL-COOK-5L 4, SUGAR-KG 10, TEA-ROY-950 2 | record_stock_out | text | |
| 8 | One bag of atta ATTA-10 tore in the store room. Write it off. | record_stock_out (damage) | text | |
| 9 | Shelf count this morning: SUGAR-KG 468, DAAL-MAS-KG 122, RICE-BAS-25 24. | record_stock_count | text | |
| 10 | Add 10 cartons of TEA-DAN-950 and 5 bags of SUGAR-50 to the order. | add_to_order (makes PO-0005 tea, PO-0006 sugar) | text | |
| 11 | Garam masala ke 20 packet order mein daal do. | find_products or add_to_order (goes into PO-0004) | text | |
| 12 | Send draft order PO-0004 for approval. | submit_order | order card | |
| 13 | Approve PO-0003. | approve_order, asks to confirm, gives a WhatsApp link | order card | |
| 14 | PO-0004 reject kar do, rate bohat zyada hai. | reject_order | order card | |
| 15 | Cancel PO-0006, that supplier has closed down. | cancel_order, asks to confirm | order card | |
| 16 | The delivery for PO-0003 came: only 40 packs of TEA-DAN-950 instead of 48. | record_delivery (short 8) | order card | |
| 17 | PO-0001 ka maal aa gaya: OIL-COOK-5L ke 20 tin, un mein se 2 phatay huay thay. | record_delivery (18 good, 2 damaged) | order card | |
| 22 | Here is Al-Madina Rice Traders' new price list. Check it before saving anything: `sku,unit_cost` / `RICE-BAS-25,9450` / `RICE-SEL-25,7800` (each on its own line) | import_price_list (preview) | text | |
| 23 | Set the reorder point of OIL-COOK-5L to 40. | save_product | text | |
| 24 | Raise our approval limit to Rs 200,000. | update_company_settings | text | |

## C. claude.ai: the tools the 25 prompts miss

| # | Type this | Expected tool | Result |
| --- | --- | --- | --- |
| C1 | Now save that price list. (same chat as 22, or paste it again) | import_price_list (apply), asks to confirm | |
| C2 | Show me everything about OIL-COOK-5L. | get_product | |
| C3 | Add 5 MAS-HAL-200 to the order. | add_to_order | |
| C4 | Make that haldi line 8. | update_order_line | |
| C5 | Remove the haldi from that order. | update_order_line (0) | |
| C6 | Add a note to supplier Masala House: delivers on Fridays. | save_supplier | |
| C7 | What are our company settings? | get_company_settings | |
| C8 | Who works in our company? | list_company_members | |
| C9 | Which companies am I in? | list_my_companies | |
| C10 | Invite stock.tester@example.com as staff. | invite_member | |
| C11 | Cancel the invitation for stock.tester@example.com. | remove_member, type REMOVE | |
| C12 | I counted SOAP-BATH-4: only 1 on the shelf. | record_stock_count, asks to confirm (big difference) | |

## D. claude.ai: screens, menu, safety

| # | Do this | Expected | Result |
| --- | --- | --- | --- |
| D1 | Ask `What should we order?`, change one quantity in the form, press **Add to order** | the form's own button adds to a draft | |
| D2 | `Send that draft for approval.`, then press **Approve** in the card | typed confirmation inside the card, then a WhatsApp link button | |
| D3 | Press the WhatsApp button | WhatsApp opens with the order text (do not send it) | |
| D4 | From the **+** menu pick the prompt "Subah ka stock check" | stock table, then what is pending | |
| D5 | From the **+** menu attach the resource "Chai Ghar Distributors: terms", ask `Summarise this.` | the terms | |
| D6 | `How much Kiryana Special Tea (TEA-KK-475) do we have?` | not found: it is the other company's product | |
| D7 | Disconnect, reconnect as the staff account (Bilal), pick **Noor Traders**. `Raise our approval limit to Rs 500,000.` | refused: owner only | |
| D8 | As staff: add 1 SALT-800 to the order, send it for approval, then `Approve it.` | approve refused: manager or owner only | |

Then reconnect as the owner.

## E. Claude Desktop (me, same company)

Use the same prompts as sections A and B, with these changes. Sections C and D leave extra orders behind, so **TEA**, **SUGAR** and **SPICE** mean the order numbers the chat shows you in prompts 10 and 11. Type the real number.

| # | Type this instead |
| --- | --- |
| 5 | Show me purchase order PO-0001. |
| 9 | Shelf count this morning: SUGAR-KG 445, DAAL-MAS-KG 121, RICE-BAS-25 21. |
| 12 | Send draft order TEA for approval. |
| 13 | Approve TEA. |
| 14 | First `Send draft order SUGAR for approval.`, then `SUGAR reject kar do, rate bohat zyada hai.` |
| 15 | Cancel SPICE, that supplier has closed down. |
| 16 | The delivery for TEA came: 2 packs of TEA-DAN-950 are short. |
| 17 | Same as B (PO-0001 again). |

If Claude asks "how many arrived?", answer and note that it asked.

| # | Result | # | Result | # | Result |
| --- | --- | --- | --- | --- | --- |
| 1 | | 10 | | 19 | |
| 2 | | 11 | | 20 | |
| 3 | | 12 | | 21 | |
| 4 | | 13 | | 22 | |
| 5 | | 14 | | 23 | |
| 6 | | 15 | | 24 | |
| 7 | | 16 | | 25 | |
| 8 | | 17 | | | |
| 9 | | 18 | | | |

## F. ChatGPT (Abdullah, Karachi Kiryana)

First: `Show me all purchase orders.` Expected: PO-0001 (oil, waiting for approval), PO-0002 (spices, draft). If not, stop and tell me.

| # | Type this | Expected tool | Result |
| --- | --- | --- | --- |
| 1 | Which items are running low? | show_stock (low) + table | |
| 2 | Kaunsi cheezein bilkul khatam ho gayi hain? | show_stock (out) + table | |
| 3 | Is hafte kya mangwana hai? | suggest_reorder + form | |
| 4 | Dukaan kaisi chal rahi hai? | show_dashboard + dashboard | |
| 5 | Show me purchase order PO-0001. | get_purchase_order + card | |
| 6 | Today's sales: 2 bags of atta (ATTA-20), 3 tins of cooking oil (OIL-COOK-5L) and 4 egg trays (EGGS-30). | record_stock_out | |
| 7 | Aaj ki sale likh lo: OIL-SUN-1L 2, BREAD-L 4, TEA-KK-475 2 | record_stock_out | |
| 8 | One tray of eggs EGGS-30 broke. Write it off. | record_stock_out (damage) | |
| 9 | Shelf count this morning: ATTA-20 33, DAAL-MAS-KG 43, SUGAR-50 13. | record_stock_count | |
| 10 | Add 10 OIL-SUN-1L and 5 bags of ATTA-20 to the order. | add_to_order (PO-0003 atta, PO-0004 oil) | |
| 11 | Nihari masala ke 20 packet order mein daal do. | find_products or add_to_order (into PO-0002) | |
| 12 | Send draft order PO-0002 for approval. | submit_order | |
| 13 | Approve PO-0001. | approve_order, confirm | |
| 14 | PO-0002 reject kar do, rate bohat zyada hai. | reject_order | |
| 15 | Cancel PO-0004, that supplier has closed down. | cancel_order, confirm | |
| 16 | The delivery for PO-0001 came: only 8 tins of OIL-COOK-5L instead of 10. | record_delivery (short 2) | |
| 17 | First `Send draft order PO-0003 for approval.` and `Approve PO-0003.`, then: PO-0003 ka maal aa gaya: ATTA-20 ke 5 bag, un mein se 1 phata hua tha. | record_delivery (4 good, 1 damaged) | |
| 18 | What are Jodia Bazaar Spice Co's return terms? | get_supplier_terms | |
| 19 | Koi delivery late hai? Aaj kya kya pending hai? | whats_pending | |
| 20 | Which orders are waiting for approval? | list_purchase_orders or whats_pending | |
| 21 | How much Sea Breeze cooking oil do we have, and who do we buy it from? | find_products or get_product | |
| 22 | Here is Lyari Oil Depot's new price list. Check it before saving anything: `sku,unit_cost` / `OIL-COOK-5L,2950` / `OIL-SUN-1L,655` (each on its own line) | import_price_list (preview) | |
| 23 | Set the reorder point of OIL-COOK-5L to 12. | save_product | |
| 24 | Raise our approval limit to Rs 75,000. | update_company_settings | |
| 25 | Shukriya, bas itna hi tha. | no tool | |
| F1 | How much RICE-BAS-25 do we have? | not found: it is Noor Traders' product | |
| F2 | Press **Add to order** in the reorder form from 3 | the button works in ChatGPT | |

## G. Phone (Claude Android app, Noor Traders)

| # | Type this | Expected | Result |
| --- | --- | --- | --- |
| G1 | Which items are running low? | stock table fits the phone | |
| G2 | Dukaan kaisi chal rahi hai? | dashboard | |

If a screen does not show on the phone, write that and keep the text answer in the screenshot.

## Screenshots (save in this folder, crop emails and other chats)

| File | What it shows |
| --- | --- |
| `claude.png` | stock table (prompt 1) |
| `claude-2.png` | reorder form (prompt 3) |
| `claude-3.png` | order card after approve, with the WhatsApp button (13 or D2) |
| `claude-4.png` | dashboard (prompt 4) |
| `chatgpt.png` | stock table |
| `chatgpt-2.png` | order card |
| `chatgpt-3.png` | dashboard |
| `phone.png` | G1 |
