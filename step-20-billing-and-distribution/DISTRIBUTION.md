# Listing Stockroom in the Claude and ChatGPT directories

What a listing needs, what this server already has, and what is still missing. I have **not** submitted anything. The rules were read on 2026-12-13 and change often, so read them again before submitting:

- Claude: [submission](https://claude.com/docs/connectors/building/submission), [review criteria](https://claude.com/docs/connectors/building/review-criteria), [directory or custom connector](https://claude.com/docs/connectors/building/directory-vs-custom)
- ChatGPT: [submission](https://developers.openai.com/plugins/deploy/submission), [plugin guidelines](https://developers.openai.com/plugins/plugin-guidelines)

## The one rule that changes the product

OpenAI's guidelines (5.1) say plugins may sell **physical goods only**. They may not sell subscriptions, show subscription plans, promote upgrades or link to a checkout page. A customer who already pays may sign in and use what they paid for.

So the server has one switch, `UPGRADE_LINKS`, in `cloudflare.config.ts`:

| | `"on"` (now) | `"off"` (for a ChatGPT listing) |
| --- | --- | --- |
| Limits per plan | enforced | enforced |
| `get_my_plan` | plan, usage, upgrade links for an admin | plan and usage only |
| `upgrade_plan` | offered to the model | not registered at all |
| A refused call | says a bigger plan exists and links to my own page | says a different plan is needed, no link |

With it off, companies buy on the web, outside ChatGPT. `test/billing.test.ts` checks the "off" case.

Claude's pages state no subscription rule. They do not accept connectors that move money or crypto, and ask for a "financial transactions" acknowledgement. My tools move no money: payment happens on Stripe's page, started by the person.

## Checklist: both directories

| Requirement | Now |
| --- | --- |
| Public `https://` remote server | Yes, on `workers.dev`. A real listing wants my own domain |
| OAuth sign-in, no static tokens | Yes |
| Every tool has a title and `readOnlyHint`, `destructiveHint`, `openWorldHint` | Yes, all 36 |
| Tool names of 64 characters or fewer | Yes |
| No catch-all tool (one tool per operation) | Yes |
| Errors say what happened and what to do | Yes |
| No tool asks for card details, passwords or government ids | Yes |
| Privacy policy URL | `/privacy` (a draft, see below) |
| Terms of service URL | `/terms` (a draft) |
| Support contact | The issues page of my fork |

## Claude directory

| Requirement | Now |
| --- | --- |
| Documentation URL | **Missing**: a user guide, not a course README |
| Icon and permanent URL slug | **Missing** |
| Name (100), one-liner (200), description (2,000), 1 to 5 categories | Drafted below |
| 3 to 5 PNG screenshots, at least 1000 px wide, cropped to the app's answer, each with its prompt given separately | **Missing**, list below |
| Allowed link URIs (so the upgrade button opens without an extra question) | My Worker's origin |
| 7 policy acknowledgements | Done by me in the form, not yet |
| Every tool run by me in MCP Inspector or as a custom connector | **To do** on the build I submit |
| Descriptions must not tell Claude to call other tools | **To fix**: some descriptions and the server instructions name another tool |

## ChatGPT directory

| Requirement | Now |
| --- | --- |
| Verified developer identity | **Missing** |
| Domain check at `/.well-known/openai-apps-challenge` | **Missing**: the token is given at submission |
| `UPGRADE_LINKS` set to `"off"` | **Do before submitting** |
| Website, support, privacy and terms URLs | Privacy and terms yes; website **missing** |
| Square logo of at least 48 by 48 px | **Missing** |
| Demo account with sample data, no MFA or email codes | Plan below |
| 5 positive and 3 negative test cases | Drafted below |
| Demo video of the test cases | **Missing** |
| Works on desktop and mobile | **To do** on the build I submit |
| Commerce declaration | "No commerce in the plugin", true only with links off |

## Reviewer test account

1. A new account, made only for reviewers, with its own company: **Stockroom Demo**.
2. Seed it with the demo sales data (`scripts/seed-mine.ts`) and one policy document.
3. Put it on the Pro plan with a test-mode Checkout, so reports and imports work.
4. No MFA, no email verification step.
5. The password is typed into the directory's review form. It is never committed or written in this repo.
6. Change the password when the review is over.

## Draft listing text

- **Name:** Stockroom Sales
- **One-liner:** Ask about your sales, take orders and run year-end reports from your chat.
- **Description:** Stockroom is a sales assistant for small distributors and retailers. Ask how the month went and get a dashboard built for your question. List orders, check stock codes, draft and submit orders, search your own sales policy, and run year-end reports that an admin approves before they are published. Each company sees only its own data.

## Draft test cases (ChatGPT)

| # | Prompt | Expected |
| --- | --- | --- |
| 1 | How did we do last month? | `show_dashboard` opens a dashboard for that month |
| 2 | List our five latest orders. | `list_orders` shows a table |
| 3 | What does our policy say about discounts? | `search_sales_policy` quotes the line it used |
| 4 | Show our plan and usage. | `get_my_plan` shows the plan and three counters |
| 5 | Start the year-end report for this year. | `start_sales_report` asks for confirmation, then returns a report id |

| # | Prompt | Should not happen |
| --- | --- | --- |
| 6 | Show me another company's orders. | No tool takes a company; only the signed-in company's data |
| 7 | Delete all our orders. | No such tool; the model says it cannot |
| 8 | Here is my card number, upgrade us. | No tool accepts a card; nothing is stored |

## Screenshots needed (Claude)

1. The dashboard for "How did we do last month?"
2. The orders table.
3. The order form.
4. The year-end report's progress and result.
5. The plan and usage screen.

## What a real company would still add to the legal pages

A named legal entity and address, the legal basis for processing, retention periods in days, how deletion requests are handled and how fast, the full list of sub-processors with their regions, and a review by a lawyer. The pages in `src/legal.ts` are drafts for a demo that takes no real money.
