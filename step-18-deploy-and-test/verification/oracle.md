# Business oracle: step 18, rerun on staging

**Who did what, honestly.** I was short of time, so I asked Claude to reuse step 17's oracle for staging, run it and compare. Claude also chose the cases and the match rule. That is weaker than answers I worked out by hand, and I say so in [../VERIFICATION.md](../VERIFICATION.md).

**How it ran.** 19 December 2026, on the **staging** Neon branch `step-18-staging`, as the branch owner, inside `BEGIN READ ONLY … ROLLBACK`. The queries in [oracle.sql](oracle.sql) read the raw tables and none of the server's code. Revenue = quantity × the price actually paid (`unit_price`). This is the gate in [../RELEASE.md](../RELEASE.md): it runs on staging before I approve production.

**Company under test:** Shazil Traders (staging), org `RqzQKkyGz15Cfnh59vJhYI16fpsrOeaz`, the company I made on staging on 12 December. The staging branch was copied from step 17's branch, so it also holds the step 17 companies.

**Match rule (fixed before comparing):** counts exact, money exact to the rupee, ranked lists (top 5) in the same order, other lists as sets, refusals must show no other company's data.

| # | Question | Oracle (staging) | Tool result over MCP (staging connector) | Match? |
|---|---|---|---|---|
| 1 | March 2026 | 27 orders, Rs 401,490 | `get_sales_summary` all_time: March 27, 401,490 | yes |
| 2 | Top 5 customers, 2026 | Al-Madina 439,610 · Pak Super Store 336,750 · Bismillah 313,920 · City Mart 261,230 · Rehman Brothers 251,040 | same 5, same order, same totals | yes |
| 3 | Average order value, 2026 | 192 orders, Rs 3,452,130, Rs 17,979.84 | 192, 3,452,130, 17,979.84 | yes |
| 4 | Order SO-0042 | 3 lines, Rs 17,330 | same lines, total 17,330 | yes |
| 5 | Never sold | Corn Flakes 500g, Floor Cleaner 1L, Pure Honey 500g | the same 3 | yes |
| 6 | Revenue by city, 2025 | Karachi 129,090 · Islamabad 43,330 · Lahore 31,270 · Peshawar 18,810 · Faisalabad 17,960 | same | yes |
| 7 | Months of 2026 | 11 months (no December orders in this company) | `get_sales_summary` all_time: same 11 months for 2026 | yes |
| 8 | planted: March at today's list price | Rs 427,150 | tool: 401,490 | **no, as planted**: caught |
| 9 | All time | 209 orders, Rs 3,692,590 | totals 209, 3,692,590 | yes (three seeded companies have the same total, so case 10 is the isolation test) |
| 10 | Another company's order | SO-0210 and SO-0212 exist only in other companies | `get_order`: "No order with that number in your company." for both | yes |

**Summary:** 9 of 9 real cases match on staging; the planted case is caught. The numbers differ from step 17's production company where they should (192 orders in 2026 here, 193 there, because that company made one order in December).
