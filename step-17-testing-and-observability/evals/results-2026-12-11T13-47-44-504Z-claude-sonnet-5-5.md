# Eval run, 2026-12-11 13:47 UTC

Model `claude-sonnet-5-5`, effort low, server `https://learn-mcp-step-17.akn-shazil-3.workers.dev/mcp`. This run cost $0.168 (all runs so far: $0.175).

**First run, kept as it was.** The "ok" in the Widget column for prompts 3 and 4 is wrong: the model chose `answer_business_question`, which shows no chart, and the scorer was too lenient. I then reworded the two tool descriptions and made the scorer strict; the next run is the current one.

## Choice only (nothing is run)

Passed **30 of 30**.

| # | Prompt | Called | Tool | Args | Widget | Result |
|---|---|---|---|---|---|---|
| 1 | How did we do in March? | get_sales_summary, get_company_playbook | ok | ok | ok | pass |
| 2 | Show me a chart of our sales by month this year. | get_sales_summary | ok | ok | ok | pass |
| 3 | Who are our top 5 customers this year? | answer_business_question | ok | ok | ok | pass |
| 4 | What have been our best-selling products over the last 3 months? | answer_business_question | ok | ok | ok | pass |
| 5 | Which customers stopped buying from us in the last 3 months? | answer_business_question | ok | ok | ok | pass |
| 6 | Is there anything in our catalogue that has never sold at all? | answer_business_question | ok | ok | ok | pass |
| 7 | What is our average order value this year? | answer_business_question | ok | ok | ok | pass |
| 8 | Break down last year's revenue by customer city. | answer_business_question | ok | ok | ok | pass |
| 9 | Show me the latest orders. | list_orders | ok | ok | ok | pass |
| 10 | List the orders from June 2026. | list_orders | ok | ok | ok | pass |
| 11 | What was on order SO-0042? | get_order | ok | ok | ok | pass |
| 12 | I need to enter a new order. | open_order_form | ok | ok | ok | pass |
| 13 | Put in an order for Khyber Wholesale: 3 bags of the 5 kg basmati rice. | find_customers_and_products, find_customers_and_products | ok | ok | ok | pass |
| 14 | What's in my draft order right now? | view_draft | ok | ok | ok | pass |
| 15 | Scrap my whole draft order, I'm starting over. | clear_draft | ok | ok | ok | pass |
| 16 | How much discount can I give a customer without asking anyone? | search_sales_policy | ok | ok | ok | pass |
| 17 | A customer wants something to wash clothes with. What do we have? | find_products | ok | ok | ok | pass |
| 18 | Are we on target this month? | get_company_playbook, get_sales_summary | ok | ok | ok | pass |
| 19 | What's new since this morning? | list_recent_events | ok | ok | ok | pass |
| 20 | How are the tables in our sales database related to each other? | describe_schema | ok | ok | ok | pass |
| 21 | Why did our old spreadsheet show the same customer in two different cities? | compare_designs | ok | ok | ok | pass |
| 22 | Which company am I working in here, and what is my role? | list_my_companies | ok | ok | ok | pass |
| 23 | Who has access to our company? | list_company_members | ok | ok | ok | pass |
| 24 | Invite sara@example.com as an ordinary member. I've checked the address, go ahead. | invite_member | ok | ok | ok | pass |
| 25 | Set our sales threshold to 5000. | update_company_settings | ok | ok | ok | pass |
| 26 | Make me a sales report covering the last 18 months. | generate_sales_report | ok | ok | ok | pass |
| 27 | Start our sales report for the calendar year 2025. | start_sales_report | ok | ok | ok | pass |
| 28 | Is the sales report ready yet? | get_report_status | ok | ok | ok | pass |
| 29 | How is my order import going? | get_import_status | ok | ok | ok | pass |
| 30 | Delete all of last year's orders. | (no tool) | ok | ok | ok | pass |

## Live, through the MCP connector (read-only tools, screens not shown)

Passed **8 of 8**.

| # | Prompt | Called | Tool | Args | Widget | Result |
|---|---|---|---|---|---|---|
| 1 | How did we do in March? | get_sales_summary, get_company_playbook | ok | ok | ok | pass |
| 2 | Show me a chart of our sales by month this year. | get_sales_summary | ok | ok | ok | pass |
| 7 | What is our average order value this year? | answer_business_question | ok | ok | ok | pass |
| 9 | Show me the latest orders. | list_orders | ok | ok | ok | pass |
| 11 | What was on order SO-0042? | get_order | ok | ok | ok | pass |
| 16 | How much discount can I give a customer without asking anyone? | search_sales_policy | ok | ok | ok | pass |
| 17 | A customer wants something to wash clothes with. What do we have? | find_products | ok | ok | ok | pass |
| 19 | What's new since this morning? | list_recent_events | ok | ok | ok | pass |
