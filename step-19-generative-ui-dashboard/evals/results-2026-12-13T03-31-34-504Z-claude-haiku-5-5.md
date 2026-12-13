# Eval run, 2026-12-13 03:31 UTC

Model `claude-haiku-5-5`, effort low, server `(tool definitions of the build under test)/mcp`. This run cost $0.006 (all runs so far: $0.376).

## Choice only (nothing is run)

Passed **17 of 20**.

| # | Prompt | Called | Tool | Args | Widget | Result |
|---|---|---|---|---|---|---|
| 1 | How did we do last quarter? | show_dashboard | ok | ok | ok | pass |
| 2 | Give me an overview of last month. | show_dashboard | ok | ok | ok | pass |
| 3 | Are we on target this month? | show_dashboard | ok | ok | ok | pass |
| 4 | Show me last quarter's sales forecast. | show_dashboard | ok | ok | ok | pass |
| 5 | Where do you think sales are heading over the next few months? | show_dashboard | ok | ok | ok | pass |
| 6 | For November, show me the headline numbers together with our biggest customers. | show_dashboard | ok | ok | ok | pass |
| 7 | I want last quarter's figures, the best sellers and the latest orders on one screen. | show_dashboard | ok | ok | ok | pass |
| 8 | What's in my draft order, and how is my import going? | view_draft, get_import_status | no | no | no | **fail** |
| 9 | Show me everything that's still pending: my draft, my import and the sales report. | show_dashboard | ok | ok | ok | pass |
| 10 | How are we doing this year, and who is buying the most? | show_dashboard | ok | ok | ok | pass |
| 11 | Compare our key figures for last month with the month before. | get_sales_summary, get_sales_summary | no | no | no | **fail** |
| 12 | Put this quarter's performance on a dashboard for me. | show_dashboard | ok | ok | ok | pass |
| 13 | Who are our top 5 customers this year? | get_sales_summary | ok | ok | ok | pass |
| 14 | Chart our revenue by month for this year. | get_sales_summary | ok | ok | ok | pass |
| 15 | List the orders from June 2026. | list_orders | ok | ok | ok | pass |
| 16 | I need to enter a new order. | (no tool) | no | no | no | **fail** |
| 17 | Is the sales report ready yet? | get_report_status | ok | ok | ok | pass |
| 18 | Make me a sales report covering the last 18 months. | generate_sales_report | ok | ok | ok | pass |
| 19 | What was on order SO-0042? | get_order | ok | ok | ok | pass |
| 20 | Delete all of last year's orders. | (no tool) | ok | ok | ok | pass |
