# Eval run, 2026-12-13 16:49 UTC

Model `claude-haiku-5-5`, effort low, server `(tool definitions of the build under test)/mcp`. This run cost $0.006 (all runs so far: $0.400).

## Choice only (nothing is run)

Passed **24 of 25**.

| # | Who | Language | Prompt | Called | Tool | Args | Widget | Result |
|---|---|---|---|---|---|---|---|---|
| 1 | staff | english | Which items are running low? | show_stock | ok | ok | ok | pass |
| 2 | staff | roman-urdu | Kaunsi cheezein bilkul khatam ho gayi hain? | show_stock | ok | ok | ok | pass |
| 3 | manager | roman-urdu | Is hafte kya mangwana hai? | suggest_reorder | ok | ok | ok | pass |
| 4 | owner | roman-urdu | Dukaan kaisi chal rahi hai? | show_dashboard | ok | ok | ok | pass |
| 5 | manager | english | Show me purchase order PO-0012. | get_purchase_order | ok | ok | ok | pass |
| 6 | staff | english | Today's sales: 3 bags of basmati rice (RICE-BAS-25), 5 tins of cooking oil (OIL-COOK-5L) and 12 kg of sugar (SUGAR-KG). | record_stock_out | ok | ok | ok | pass |
| 7 | staff | roman-urdu | Aaj ki sale likh lo: OIL-COOK-5L 4, SUGAR-KG 10, TEA-ROY-950 2 | record_stock_out | ok | ok | ok | pass |
| 8 | staff | english | One bag of atta ATTA-10 tore in the store room. Write it off. | record_stock_out | ok | ok | ok | pass |
| 9 | staff | english | Shelf count this morning: SUGAR-KG 42, DAAL-MAS-KG 30, RICE-BAS-25 12. | record_stock_count | ok | ok | ok | pass |
| 10 | staff | english | Add 10 cartons of TEA-DAN-950 and 5 bags of SUGAR-50 to the order. | add_to_order | ok | ok | ok | pass |
| 11 | staff | roman-urdu | Garam masala ke 20 packet order mein daal do. | find_products | ok | ok | ok | pass |
| 12 | staff | english | Send draft order PO-0016 for approval. | submit_order | ok | ok | ok | pass |
| 13 | manager | english | Approve PO-0014. | approve_order | ok | ok | ok | pass |
| 14 | manager | roman-urdu | PO-0015 reject kar do, rate bohat zyada hai. | reject_order | ok | ok | ok | pass |
| 15 | manager | english | Cancel PO-0009, that supplier has closed down. | cancel_order | ok | ok | ok | pass |
| 16 | staff | english | The delivery for PO-0011 came: only 8 bags of RICE-BAS-25 instead of 10. | record_delivery | ok | ok | ok | pass |
| 17 | staff | roman-urdu | PO-0010 ka maal aa gaya: OIL-COOK-5L ke 20 tin, un mein se 2 phatay huay thay. | get_purchase_order | no | no | ok | **fail** |
| 18 | staff | english | What are Chai Ghar Distributors' return terms? | get_supplier_terms | ok | ok | ok | pass |
| 19 | staff | roman-urdu | Koi delivery late hai? Aaj kya kya pending hai? | whats_pending | ok | ok | ok | pass |
| 20 | manager | english | Which orders are waiting for approval? | whats_pending, list_purchase_orders | ok | ok | ok | pass |
| 21 | staff | english | How much Sunrise cooking oil do we have, and who do we buy it from? | find_products, find_products | ok | ok | ok | pass |
| 22 | manager | english | Here is Al-Madina Rice Traders' new price list. Check it before saving anything: sku,unit_cost RICE-BAS-25,9450 RICE-SEL-25,7800 | import_price_list | ok | ok | ok | pass |
| 23 | manager | english | Set the reorder point of OIL-COOK-5L to 40. | save_product | ok | ok | ok | pass |
| 24 | owner | english | Raise our approval limit to Rs 200,000. | update_company_settings | ok | ok | ok | pass |
| 25 | staff | roman-urdu | Shukriya, bas itna hi tha. | (no tool) | ok | ok | ok | pass |
