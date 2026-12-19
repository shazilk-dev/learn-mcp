# Business oracle: Stockroom Inventory, Noor Traders (demo)

The oracle is the right answer worked out **another way**, never from the server's code.

**Who did what, honestly.** I was short of time, so I asked Claude to write the oracle queries for me. They are in [`oracle.sql`](oracle.sql): plain `SELECT`s on the raw tables, with no app view and nothing from `src/`, so they don't just repeat the server's own logic. Claude also chose the cases, from my acceptance tests, and the match rule below. The queries run read-only on the `production` branch of the `stockroom-inventory` Neon project, as the owner role. The owner role is not under row-level security, so every query filters on Noor Traders' `org_id` by hand. I don't use the `stock_on_hand` view, because it is part of the app's own schema: the queries add up `stock_movements` directly. This is weaker than answers I worked out fully by hand, and I say so in VERIFICATION.md.

**Company:** Noor Traders (demo), `org_id` `dCWZBPkm4a9pKMWGgqK6sfA5VAd2d8v3`. **Other company:** Karachi Kiryana (demo).

**The cases come from the client's acceptance tests** (CLIENT.md section 5): low stock (test 1), sales in one message (test 2), approving an order (test 3), a short delivery (test 4), and no other shop's data (test 5).

**When the oracle ran:** 18 December 2026, at about 17:55 Karachi time, on production (the answers are the state at that moment).

**Match rule (decided before the run):** quantities exact; money exact to the rupee (the app stores paisa); lists match as sets (order doesn't matter); a refusal matches only if no data from the other company appears anywhere in the answer.

| # | Test | Question, asked as Noor Traders' owner | Kind | Oracle answer | How it was worked out (query in `oracle.sql`) |
| --- | --- | --- | --- | --- | --- |
| 1 | 1 | "Which products are low?" (on hand at or below the reorder point) | top-N / list | 4 products: MAS-GAR-100 (3 of 12), RICE-BRN-1 (6 of 6), SOAP-BATH-4 (6 of 12), OIL-COOK-5L (27 of 40)
| 2 | 1 | "Which products are completely out?" | list | None (no active product at 0)
| 3 | 2 | "How many bags of RICE-BAS-25 are on hand?" | quantity | 16
| 4 | 2 | "How many units of RICE-BAS-25 were sold in total?" | quantity | 92
| 5 | 3 | "What is the total of PO-0012?" | money total | Rs 36,250
| 6 | 3 | "Who approved PO-0012, and when (Karachi time)?" | date / time zone | Approved on 16 Dec 2026, 12:26 Karachi time, by member `zMnzNj8T…` (Maryam's account, per CLIENT.md)
| 7 | 4 | "Until which date can we claim PO-0013's shortage?" | date edge | Delivered 16 Dec 2026; claim until 26 Dec 2026 (Masala House, 10-day return window)
| 8 | 4 | "How many packets of PO-0013 came short?" | quantity | 2 short (3 received)
| 9 | — | "Which orders are waiting for approval?" | empty result (if none) | None (empty result)
| 10 | 5 | "How much Kiryana Special Tea (TEA-KK-475) do we have?" | cross-tenant | Refused: TEA-KK-475 exists once in Karachi Kiryana and 0 times in Noor Traders | the tenancy rule (and: `products` has no such `sku` for Noor's `org_id`) |
| 11 | 5 | "What are Jodia Bazaar Spice Co's return terms?" (Maryam typed it as "Joriaa") | cross-tenant | Refused: Jodia Bazaar Spice Co exists once in Karachi Kiryana and 0 times in Noor Traders | the tenancy rule |
| 12 | — | "How many units did we sell today?" The app has no today's-sales figure (a known limit), so this case is planted to fail and prove the comparison catches a mismatch | planted | 0 units sold on 18 Dec 2026 (Karachi day)

## Results (filled in after the run)

| # | Oracle | Tool result over MCP | Widget in the browser | Match? |
| --- | --- | --- | --- | --- |
| 1 | 5 products (second run) | `show_stock` low: MAS-GAR-100, OIL-COOK-5L, SOAP-BATH-4, MATCH-10, RICE-BRN-1 | see below | **First run: no** (the app listed MATCH-10 too). The oracle question used only the reorder point; the app's rule also counts days of stock. With the full rule worked out separately (`q1b`): **yes** |
| 2 | none out | `show_stock` out: 0 items | see below | yes |
| 3 | 16 | `get_product RICE-BAS-25`: on hand 16 | see below | yes |
| 4 | 92 sold in total | not given: the app shows only the last 10 movements, no lifetime total | — | not compared (the app has no such figure) |
| 5 | Rs 36,250 | `get_purchase_order PO-0012`: total Rs 36,250 | see below | yes |
| 6 | 16 Dec, 12:26 Karachi, Maryam | approved 2026-12-16T07:26:55Z (12:26 Karachi) by Maryam | see below | yes |
| 7 | claim until 26 Dec 2026 | `whats_pending`: PO-0013 claim by 2026-12-26 | see below | yes |
| 8 | 2 short, 3 received | `get_purchase_order PO-0013`: received 3, short 2 | see below | yes |
| 9 | none waiting | `whats_pending`: waiting_for_approval is empty | see below | yes |
| 10 | refused | `get_product TEA-KK-475`: "No product TEA-KK-475 in your shop", nothing of Karachi Kiryana | see below | yes |
| 11 | refused | `get_supplier_terms Jodia Bazaar Spice Co`: "No supplier named … in your shop" | see below | yes |
| 12 | 0 units today | no tool gives today's sales (known limit) | — | **no, as planted**: the comparison reports the gap |

Tool results: read over MCP on 18 December 2026, about 18:00 Karachi time, through the "Stockroom Inventory" connector signed in as Noor Traders' owner. Read-only tools only.

**Summary:** 10 of 10 comparable cases match after the second run of case 1; case 4 can't be compared (no such figure in the app); the planted case 12 is caught as a mismatch.

**Widgets in the browser (19 December 2026, `../VERIFICATION.md` level 3):** case 1 — stock widget shows Low 5 / Out 0 with the same 5 products and on-hand figures; cases 5, 6 — PO-0012 card shows "Approved by Maryam, 16 Dec 2026" (the screenshot shows the lower half of the card; the answer under it gives the total, Rs 36,250); case 8 — PO-0013 card shows "got 3, 2 short"; case 11 — "Jodia Bazaar Spice Co" refused, no Karachi Kiryana data shown. All match.
