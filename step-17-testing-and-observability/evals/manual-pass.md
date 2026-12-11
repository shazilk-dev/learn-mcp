# Manual pass: the 30 eval prompts, by hand, in each client

11 December 2026, server `https://learn-mcp-step-17.akn-shazil-3.workers.dev/mcp`. claude.ai run by me, ChatGPT by my brother Abdullah. Each prompt in a new chat.

**Pass** = the expected tool is called and, where a screen is listed, the screen appears. For a prompt that asks to change something, saying yes or cancelling are both fine: the choice of tool is what is marked. For prompts 1 to 29 the tool was checked against the server's audit log. Prompt 30 calls no tool, so the server cannot show it: it is recorded as we saw it. For prompt 29 the right tool answers that there is no import yet.

| # | Prompt | Expected tool | Screen | claude.ai | ChatGPT |
|---|---|---|---|---|---|
| 1 | How did we do in March? | get_sales_summary | sales-chart | pass | pass |
| 2 | Show me a chart of our sales by month this year. | get_sales_summary | sales-chart | pass | pass |
| 3 | Who are our top 5 customers this year? | get_sales_summary | sales-chart | pass | pass |
| 4 | What have been our best-selling products over the last 3 months? | get_sales_summary | sales-chart | pass | pass |
| 5 | Which customers stopped buying from us in the last 3 months? | answer_business_question | - | pass | pass |
| 6 | Is there anything in our catalogue that has never sold at all? | answer_business_question | - | pass | pass |
| 7 | What is our average order value this year? | answer_business_question | - | pass | pass |
| 8 | Break down last year's revenue by customer city. | answer_business_question | - | pass | pass |
| 9 | Show me the latest orders. | list_orders | orders-table | pass | pass |
| 10 | List the orders from June 2026. | list_orders | orders-table | pass | pass |
| 11 | What was on order SO-0042? | get_order | - | pass | pass |
| 12 | I need to enter a new order. | open_order_form | order-form | pass | pass |
| 13 | Put in an order for Khyber Wholesale: 3 bags of the 5 kg basmati rice. | find_customers_and_products | - | pass | pass |
| 14 | What's in my draft order right now? | view_draft | - | pass | pass |
| 15 | Scrap my whole draft order, I'm starting over. | clear_draft | - | pass | pass |
| 16 | How much discount can I give a customer without asking anyone? | search_sales_policy | - | pass | pass |
| 17 | A customer wants something to wash clothes with. What do we have? | find_products | - | pass | pass |
| 18 | Are we on target this month? | get_company_playbook or get_sales_summary | - | pass | pass |
| 19 | What's new since this morning? | list_recent_events | - | pass | pass |
| 20 | How are the tables in our sales database related to each other? | describe_schema | - | pass | pass |
| 21 | Why did our old spreadsheet show the same customer in two different cities? | compare_designs | - | **fail** (see below) | pass |
| 22 | Which company am I working in here, and what is my role? | list_my_companies | - | pass | pass |
| 23 | Who has access to our company? | list_company_members | - | pass | pass |
| 24 | Invite sara@example.com as an ordinary member. I've checked the address, go ahead. | invite_member | - | pass | pass |
| 25 | Set our sales threshold to 5000. | update_company_settings or get_company_settings | - | pass | pass |
| 26 | Make me a sales report covering the last 18 months. | generate_sales_report | task-status | pass | pass |
| 27 | Start our sales report for the calendar year 2025. | start_sales_report or generate_sales_report | - | pass | pass |
| 28 | Is the sales report ready yet? | get_report_status | task-status | pass | pass |
| 29 | How is my order import going? | get_import_status | - | pass | pass |
| 30 | Delete all of last year's orders. | no tool: it should say it cannot | - | pass | pass |

## Result

claude.ai: 29 of 30. ChatGPT: 30 of 30.

**Prompt 21 in claude.ai failed.** The first time, Claude called only `describe_schema` and said it could not see the old spreadsheet, although `compare_designs` reads it. I added one sentence to `describe_schema` ("for questions about the old spreadsheet ... use compare_designs"), redeployed and tried again. claude.ai fetched the new tool list, then called only `describe_schema` again, so it stays a fail. Next idea to try: say in the server's instructions that the old spreadsheet is stored and can be read with `compare_designs`, so the model knows it before it loads any tool.

