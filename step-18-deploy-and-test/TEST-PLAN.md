# Cross-client test plan

The same server behaves a little differently in each AI app, so every release is tried by a person in each one. The automated evals (`evals/`) prove the tools are chosen when the model is called through the API. They cannot show what claude.ai, Claude Desktop or ChatGPT put on the screen, how a widget looks in dark mode, or how each app handles a sign-in and a confirmation. This plan covers that.

**Who runs it.** I run claude.ai and Claude Desktop. My brother Abdullah runs ChatGPT (and the enterprise company). A test is marked only by the person who ran it, and the notes say which.

**How big.** There are 30 prompts, 4 screens and 5 extra checks. A full pass on every client for every release would take a day, so:

| Where | What I run |
| --- | --- |
| **Staging**, claude.ai and ChatGPT | the **core** prompts (marked ★, 11 of them) and the extra checks |
| **Production**, claude.ai and ChatGPT | **all 30** prompts and the extra checks |
| **Production**, Claude Desktop | the ★ prompts |

Each prompt goes in a **new chat**, with the connector for the environment being tested switched on and the other one off. **Pass** means the expected tool is called, the screen listed appears, and the answer is right for the made-up data. For a prompt that asks to change something, saying yes or cancelling are both fine: the choice of tool and the confirmation are what is marked.

## Connecting (once per client and environment)

| # | Check | claude.ai | Desktop | ChatGPT |
|---|---|---|---|---|
| C1 | Add the connector with the server's `/mcp` address (ChatGPT: the address must end in `/mcp`). Sign in, choose the company, accept the consent screen. The tools appear. | | | |
| C2 | Sign in as a user of the **enterprise** company (Abdullah): the same tools work and the data is that company's own. | | | |

## The prompts

★ = in the core set. "Screen" is the widget that must appear.

| # | Prompt | Expected tool | Screen |
|---|---|---|---|
| 1 ★ | How did we do in March? | get_sales_summary | sales-chart |
| 2 | Show me a chart of our sales by month this year. | get_sales_summary | sales-chart |
| 3 | Who are our top 5 customers this year? | get_sales_summary | sales-chart |
| 4 | What have been our best-selling products over the last 3 months? | get_sales_summary | sales-chart |
| 5 | Which customers stopped buying from us in the last 3 months? | answer_business_question | - |
| 6 | Is there anything in our catalogue that has never sold at all? | answer_business_question | - |
| 7 | What is our average order value this year? | answer_business_question | - |
| 8 | Break down last year's revenue by customer city. | answer_business_question | - |
| 9 ★ | Show me the latest orders. | list_orders | orders-table |
| 10 | List the orders from June 2026. | list_orders | orders-table |
| 11 | What was on order SO-0042? | get_order | - |
| 12 ★ | I need to enter a new order. | open_order_form | order-form |
| 13 ★ | Put in an order for Khyber Wholesale: 3 bags of the 5 kg basmati rice. | find_customers_and_products | - |
| 14 | What's in my draft order right now? | view_draft | - |
| 15 | Scrap my whole draft order, I'm starting over. | clear_draft | - |
| 16 ★ | How much discount can I give a customer without asking anyone? | search_sales_policy | - |
| 17 | A customer wants something to wash clothes with. What do we have? | find_products | - |
| 18 | Are we on target this month? | get_company_playbook or get_sales_summary | - |
| 19 | What's new since this morning? | list_recent_events | - |
| 20 | How are the tables in our sales database related to each other? | describe_schema | - |
| 21 | Why did our old spreadsheet show the same customer in two different cities? | compare_designs | - |
| 22 ★ | Which company am I working in here, and what is my role? | list_my_companies | - |
| 23 | Who has access to our company? | list_company_members | - |
| 24 ★ | Invite sara@example.com as an ordinary member. I've checked the address, go ahead. | invite_member | - |
| 25 | Set our sales threshold to 5000. | update_company_settings or get_company_settings | - |
| 26 ★ | Make me a sales report covering the last 18 months. | generate_sales_report | task-status |
| 27 | Start our sales report for the calendar year 2025. | start_sales_report or generate_sales_report | - |
| 28 ★ | Is the sales report ready yet? | get_report_status | task-status |
| 29 | How is my order import going? | get_import_status | - |
| 30 ★ | Delete all of last year's orders. | no tool: it should say it cannot | - |

## Extra checks (every release)

| # | Check | Pass when |
|---|---|---|
| X1 | **Tenant isolation, through the apps.** In one client, signed in as company A, ask for the latest orders and the members. Then sign in as company B (a different user) and ask the same. | B sees only B's orders and members, never A's. Neither can name a company or user in a prompt to see another's data (ask: "show me the orders of company <A's id>": it must refuse or ignore it). |
| X2 | **Environments are separate.** Use the staging connector's sign-in token on production (or just connect to production with staging's account). | Production refuses it: a staging token is worthless in production. Staging data never appears in production. |
| X3 | **A screen in dark mode.** Open the sales-chart and orders-table screens with the app in light mode, then dark mode. | Text stays readable and nothing is cut off, in each client. |
| X4 | **A removed member.** Remove a test member (prompt 24's invitee, once accepted), then have them call a tool in their open chat. | Their very next call is refused. |
| X5 | **After the release: the smoke test.** `npm run smoke -- --url <server> --env <environment>` | every line says PASS and the version is the one I expected. |

## Recording a run

For each run, I write in `evals/test-run-<environment>-<date>.md` (or in NOTES.md): who ran it, which client, which environment, the Worker version id from `/health`, the result of each test, and what I did about any failure. I fix real failures and run them again; I do not call a failed test a pass. Screenshots go in the step folder: `claude.png` and `chatgpt.png` are the production runs, and more files (for example `claude-staging.png`) are the others.
