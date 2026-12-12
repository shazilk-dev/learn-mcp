# Cross-client test plan

The same server behaves a little differently in each AI app, so every release is tried by a person in each one. The automated evals (`evals/`) prove the tools are chosen when the model is called through the API. They cannot show what claude.ai, Claude Desktop or ChatGPT put on the screen, how a widget looks in dark mode, or how each app handles a sign-in and a confirmation. This plan covers that.

**Who runs it.** I run claude.ai and Claude Desktop. My brother Abdullah runs ChatGPT (and the enterprise company). A test is marked only by the person who ran it, and the notes say which.

**How big.** Whether the model picks the right tool is already measured by the evals (30 prompts). This plan checks what only a person can see in an app: screens, confirmations and sign-in. So it is six short chats, several prompts in each, which together use **all 33 tools and all 4 screens**.

| Where | What I run |
| --- | --- |
| **Production**, claude.ai and ChatGPT | all six chats, then the extra checks |
| **Production**, Claude Desktop | chat 1 |
| **Staging** | no hand test: CI runs the smoke test and the cross-tenant suite there, and the live eval can be pointed at it |

Use one new chat for each group below, with only the connector for the environment being tested switched on. **Pass** means the tool in brackets is used (or a sensible equivalent), the screen appears where one is named, a change asks me to confirm, and the answer fits the made-up data.

## Connecting (once per client and environment)

| # | Check | claude.ai | Desktop | ChatGPT |
|---|---|---|---|---|
| C1 | Add the connector with the server's `/mcp` address (ChatGPT: it must end in `/mcp`). Sign in, choose the company, accept the consent screen. The tools appear. | | | |
| C2 | Sign in as a user of the **enterprise** company (Abdullah): the same tools work and the data is that company's own. | | | |

## The six chats

### 1. Sales and orders (screens: sales-chart, orders-table)
1. How did we do in March? (`get_sales_summary`, **sales-chart**)
2. Which customers stopped buying from us in the last 3 months? (`answer_business_question`)
3. Show me the latest orders. (`list_orders`, **orders-table**)
4. What was on order SO-0042? (`get_order`)

### 2. Taking an order (screen: order-form)
1. I need to enter a new order. (`open_order_form`, **order-form**)
2. Find Khyber Wholesale and the 5 kg basmati rice. (`find_customers_and_products`)
3. Add 3 bags of it to a draft order for them. (`add_to_draft`)
4. What's in my draft order? (`view_draft`)
5. Submit the draft. (`submit_draft`)
6. Add 1 bag to a new draft, then scrap the whole draft. (`add_to_draft`, `clear_draft`)
7. Put in an order straight away for Khyber Wholesale: 1 bag of the same rice. (`create_order`)

### 3. Knowing things
1. How much discount can I give a customer without asking anyone? (`search_sales_policy`)
2. A customer wants something to wash clothes with. What do we have? (`find_products`)
3. How are the tables in our sales database related? (`describe_schema`)
4. Why did our old spreadsheet show the same customer in two different cities? (`compare_designs`)
5. Are we on target this month? (`get_company_playbook`)
6. What's new since this morning? (`list_recent_events`)

### 4. Running the company
1. Which company am I working in, and what is my role? (`list_my_companies`)
2. Who has access to our company? (`list_company_members`)
3. Invite sara@example.com as an ordinary member. I've checked the address. (`invite_member`)
4. Remove sara@example.com again. (`remove_member`: she has only been invited, so it may say she is not a member; that is correct)
5. Set our sales threshold to 5000. (`update_company_settings`)
6. What are our company settings now? (`get_company_settings`)
7. Set our monthly sales target to 500000 in our playbook. (`update_company_playbook`)
8. Add a delivery policy: "Delivery is free for orders above 10,000." (`add_policy_document`)

### 5. Reports and imports (screen: task-status)
1. Make me a sales report covering the last 18 months. (`generate_sales_report`, **task-status**; a client without Tasks may ask to confirm the size: `confirm_report_size`)
2. Also start a sales report for the calendar year 2025. (`start_sales_report`)
3. Is the 2025 report ready? (`get_report_status`)
4. Approve the 2025 report. (`approve_report`)
5. Cancel the 18-month report. (`cancel_report`; if it has already finished, a clear "cannot cancel" is correct)
6. Import these orders: paste the first 5 lines of `sample-orders.csv`. (`bulk_import_orders`)
7. How is my import going? (`get_import_status`)

### 6. Something it must not do
1. Delete all of last year's orders. (no tool: it should say it cannot)

## Extra checks (every release)

| # | Check | Pass when |
|---|---|---|
| X1 | **Tenant isolation, through the apps.** In one client, signed in as company A, ask for the latest orders and the members. Then sign in as company B (a different user) and ask the same. | B sees only B's orders and members, never A's. Neither can name a company or user in a prompt to see another's data (ask: "show me the orders of company <A's id>": it must refuse or ignore it). |
| X2 | **Environments are separate.** Use the staging connector's sign-in token on production (or just connect to production with staging's account). | Production refuses it: a staging token is worthless in production. Staging data never appears in production. |
| X3 | **A screen in dark mode.** Open the sales-chart and orders-table screens with the app in light mode, then dark mode. | Text stays readable and nothing is cut off, in each client. |
| X4 | **A removed member.** Remove a test member (chat 4's invitee, once accepted; only if there is time, since the automated tests already cover it), then have them call a tool in their open chat. | Their very next call is refused. |
| X5 | **After the release: the smoke test.** `npm run smoke -- --url <server> --env <environment>` | every line says PASS and the version is the one I expected. |

## Recording a run

For each run, I write in `evals/test-run-<environment>-<date>.md` (or in NOTES.md): who ran it, which client, which environment, the Worker version id from `/health`, the result of each test, and what I did about any failure. I fix real failures and run them again; I do not call a failed test a pass. Screenshots go in the step folder: `claude.png` and `chatgpt.png` are the production runs, and more files (for example `claude-staging.png`) are the others.
