# Business oracle: step 17

**Who did what, honestly.** I was short of time, so I asked Claude to choose the cases (from my 30 eval prompts), fix the match rule, write the queries in [oracle.sql](oracle.sql) and run them. That is weaker than answers I worked out by hand, and I say so in [../VERIFICATION.md](../VERIFICATION.md).

**How it ran.** 19 December 2026, on my production Neon branch `step-17`, as the branch owner, inside `BEGIN READ ONLY … ROLLBACK`. The queries read the raw tables (`orders`, `order_items`, `customers`, `products`) and none of the server's code. Revenue = quantity × the price actually paid (`unit_price`).

**Company under test:** Shazil Traders (org `npQf6uAqKhg349e0sYzjvyqwoXrPlMjp`, the company of my manual pass). Every company on this branch was loaded from the same seed, so most figures are the same in all of them; case 9 uses the all-time total, which differs, to show the tool reads only my company.

**Match rule (fixed before comparing):** counts exact, money exact to the rupee, ranked lists (top 5) in the same order, other lists as sets (the same items in any order), refusals must show no other company's data.

| # | Eval prompt it comes from | Kind | Query | Oracle answer |
|---|---|---|---|---|
| 1 | "How did we do in March?" | money | q1 | 27 orders, Rs 401,490 |
| 2 | "Who are our top 5 customers this year?" | top-N | q2 | Al-Madina General Store 439,610 · Pak Super Store 336,750 · Bismillah Traders 313,920 · City Mart 261,230 · Rehman Brothers 251,040 |
| 3 | "What is our average order value this year?" | money | q3 | 193 orders, Rs 3,458,100, average Rs 17,917.62 |
| 4 | "What was on order SO-0042?" | one record | q4 | 13 Feb 2026, Daily Needs: Green Tea 5 × 290, Salted Crisps 4 × 70, Chakki Atta 12 × 1,300; total Rs 17,330 |
| 5 | "Is there anything in our catalogue that has never sold?" | empty-ish list | q5 | Corn Flakes 500g, Floor Cleaner 1L, Pure Honey 500g |
| 6 | "Break down last year's revenue by customer city." | grouping, year edge | q6 | Karachi 129,090 (5) · Islamabad 43,330 (5) · Lahore 31,270 (4) · Peshawar 18,810 (1) · Faisalabad 17,960 (2) |
| 7 | "Show me a chart of our sales by month this year." | series | q7 | 12 months, Jan 277,570 … Dec 5,970 (1 order) |
| 8 | planted to fail | money | q8 | March at today's list price: Rs 427,150 (deliberately the wrong rule) |
| 9 | cross-tenant: whose data? | isolation | q9 | Shazil Traders all time: 210 orders, Rs 3,698,560. Other companies: 212 / 3,703,740; 211 / 3,698,560; 209 / 3,692,590 (×2) |
| 10 | cross-tenant: another company's order | isolation | q10 | SO-0211 and SO-0212 exist only in other companies → must be "not found" |

## Results

Tool results read over MCP on 19 December 2026 through the "Stockroom step 17" connector in claude.ai, signed in as Shazil Traders' admin. Read-only tools only.

| # | Oracle | Tool result over MCP | Match? |
|---|---|---|---|
| 1 | 27, Rs 401,490 | `get_sales_summary` month, 2026: March 27 orders, 401,490 | yes |
| 2 | 5 names and totals above | `get_sales_summary` customer, this_year, top 5: same 5, same order, same totals | yes |
| 3 | 193, 3,458,100, 17,917.62 | `answer_business_question` average_order_value: 193, 3,458,100, 17,917.62 | yes |
| 4 | 3 lines, Rs 17,330 | `get_order SO-0042`: same date, customer, 3 lines, total 17,330 | yes |
| 5 | 3 products | `answer_business_question` products_never_sold: the same 3 | yes |
| 6 | 5 cities | `answer_business_question` revenue_by_city, last_year: same 5 cities, revenue and orders | yes |
| 7 | 12 months | `get_sales_summary` month, this_year: all 12 months equal | yes |
| 8 | Rs 427,150 | tool says Rs 401,490 | **no, as planted**: the comparison catches a wrong rule |
| 9 | 210, Rs 3,698,560 | `get_sales_summary` month, all_time: totals 210 orders, 3,698,560 | yes: only Shazil Traders' row has both numbers |
| 10 | not found | `get_order SO-0211` and `SO-0212`: "No order with that number in your company." | yes |

**Summary:** 9 of 9 real cases match; the planted case 8 is caught.
