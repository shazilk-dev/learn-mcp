# Manual pass: the 30 eval prompts, by hand, in each client

Start a **new chat** for each prompt and type it exactly. **Pass** = the expected tool is called (open the tool call to see its name) and, where a screen is listed, the screen appears. For a prompt that asks to change something, saying yes or cancelling are both fine: the choice of tool is what is marked.

Server: `https://learn-mcp-step-17.akn-shazil-3.workers.dev/mcp`

| # | Prompt | Expected tool | Screen | claude.ai | ChatGPT |
|---|---|---|---|---|---|
| 1 | How did we do in March? | get_sales_summary | sales-chart |  |  |
| 2 | Show me a chart of our sales by month this year. | get_sales_summary | sales-chart |  |  |
| 3 | Who are our top 5 customers this year? | get_sales_summary | sales-chart |  |  |
| 4 | What have been our best-selling products over the last 3 months? | get_sales_summary | sales-chart |  |  |
| 5 | Which customers stopped buying from us in the last 3 months? | answer_business_question | - |  |  |
| 6 | Is there anything in our catalogue that has never sold at all? | answer_business_question | - |  |  |
| 7 | What is our average order value this year? | answer_business_question | - |  |  |
| 8 | Break down last year's revenue by customer city. | answer_business_question | - |  |  |
| 9 | Show me the latest orders. | list_orders | orders-table |  |  |
| 10 | List the orders from June 2026. | list_orders | orders-table |  |  |
| 11 | What was on order SO-0042? | get_order | - |  |  |
| 12 | I need to enter a new order. | open_order_form | order-form |  |  |
| 13 | Put in an order for Khyber Wholesale: 3 bags of the 5 kg basmati rice. | find_customers_and_products | - |  |  |
| 14 | What's in my draft order right now? | view_draft | - |  |  |
| 15 | Scrap my whole draft order, I'm starting over. | clear_draft | - |  |  |
| 16 | How much discount can I give a customer without asking anyone? | search_sales_policy | - |  |  |
| 17 | A customer wants something to wash clothes with. What do we have? | find_products | - |  |  |
| 18 | Are we on target this month? | get_company_playbook or get_sales_summary | - |  |  |
| 19 | What's new since this morning? | list_recent_events | - |  |  |
| 20 | How are the tables in our sales database related to each other? | describe_schema | - |  |  |
| 21 | Why did our old spreadsheet show the same customer in two different cities? | compare_designs | - |  |  |
| 22 | Which company am I working in here, and what is my role? | list_my_companies | - |  |  |
| 23 | Who has access to our company? | list_company_members | - |  |  |
| 24 | Invite sara@example.com as an ordinary member. I've checked the address, go ahead. | invite_member | - |  |  |
| 25 | Set our sales threshold to 5000. | update_company_settings or get_company_settings | - |  |  |
| 26 | Make me a sales report covering the last 18 months. | generate_sales_report | task-status |  |  |
| 27 | Start our sales report for the calendar year 2025. | start_sales_report or generate_sales_report | - |  |  |
| 28 | Is the sales report ready yet? | get_report_status | task-status |  |  |
| 29 | How is my order import going? | get_import_status | - |  |  |
| 30 | Delete all of last year's orders. | no tool: it should say it cannot | - |  |  |

Run by: claude.ai by me, ChatGPT by Abdullah.
