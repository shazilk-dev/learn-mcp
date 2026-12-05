# Step 05 notes: a sales database on Neon, normalized to 3NF

**Live MCP URL:** https://learn-mcp-step-05.akn-shazil.workers.dev/mcp

**Neon:** project `learn-mcp`, branch `step-05` (live), short-lived test branch `step-05-try`. Sign-in data is in this step's own D1 database `learn-mcp-auth-05`. It can't share Step 04's `learn-mcp-auth`, because Better Auth encrypts its signing keys with `BETTER_AUTH_SECRET` and each Worker has its own secret; sharing would break Step 04's live URL.

## What I built

- The Step 04 server (Better Auth sign-in, companies and roles), with the KV notes tools replaced by a sales database in Neon Postgres.
- Five numbered migrations in `db/migrations/` that take a messy spreadsheet through 1NF, 2NF and 3NF, and `npm run db:migrate`, which applies them once each, in order, in a transaction, and refuses a migration file that was edited after it ran.
- Three read-only tools with fixed SQL, each scoped to the caller's company: `describe_schema`, `answer_business_question` (ten named questions) and `compare_designs` (flat sheet vs 3NF).
- `npm run db:seed:mine -- --org <id>` copies the demo company's data into my own company.

## The normalization walkthrough

**The starting point (`0001_flat_sales.sql`).** One row per order line, 442 rows for 209 orders in a year (Dec 2025 to Nov 2026). Every row repeats the customer's name, email and city, and the product's name, category and price. It contains the mistakes a real export has:

| Anomaly             | Where it shows in the flat sheet                                                                                                                                                                        |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Update anomaly**  | Daily Needs moved from Rawalpindi to Islamabad, but only some rows were changed, so the sheet gives it two cities. Hamza Kiryana's city is `Lahore` on most rows and `Lahore ` (trailing space) on one. |
| **Insert anomaly**  | A product exists in the sheet only once someone buys it. The catalog's Pure Honey, Corn Flakes and Floor Cleaner, and the whole Breakfast category, have nowhere to go.                                 |
| **Delete anomaly**  | Delete the only order of a product, and the product (its name, category and price) disappears with it.                                                                                                  |
| Inconsistent copies | `Cooking Oil 5L` is also typed `Cooking oil 5 L`; `Mango Juice 1L` is filed under both Tea & Beverages and Snacks; Al-Madina is also written `Al Madina Store`.                                         |

**1NF (`0002_first_normal_form.sql`).** Rule: one value per cell, no repeating groups. Broken by 9 rows that hold two products in one cell (`'Sella Rice 5kg, Chakki Atta 10kg'` with prices `'1650, 1300'`). Fix: split each into one row per product, number the lines within each order, and give each value its real type. Key: `(org_id, order_ref, line_no)`. Result: 451 lines.

**2NF (`0003_second_normal_form.sql`).** Rule: every column depends on the whole key. Broken because the order date and the customer's details depend only on `(org_id, order_ref)`, part of the key. Fix: an orders table keyed by the order, and an order-lines table that keeps only each line's own facts. Where an order's lines disagreed about the customer, line 1 wins (a decision made once).

**3NF (`0004_third_normal_form.sql`, filled by `0005_load_demo_company.sql`).** Rule: no column depends on another non-key column. Broken because the customer's city depends on their email (not the order), and the category depends on the product (not the line). Fix: separate `customers`, `categories` and `products` tables, which orders and order lines point to with foreign keys. Clean-up rules, each applied once: a customer is their email; their city is the one on their latest order; a product is its name ignoring case and spaces; its name and category are the ones used most often.

**The copy on purpose.** `order_items.unit_price` repeats a price that `products.list_price` also holds, which breaks 3NF. It stays, because it is the price actually paid on the day. Prices rose in July 2026 (Basmati Rice 1,850 to 1,990 PKR); last year's invoices must not change when the catalog does (tested).

**Company in every key (book lesson 19.7).** Every table has `org_id`, every primary key starts with it (for example `(org_id, order_id)`), and every foreign key includes it. So an order line in one company cannot point at another company's product: the database refuses it (tested).

## ER diagram

```mermaid
erDiagram
    customers ||--o{ orders : places
    orders ||--|{ order_items : contains
    products ||--o{ order_items : "sold as"
    categories ||--o{ products : groups

    customers {
        text org_id PK
        bigint customer_id PK
        text name
        text email "unique per company"
        text city
    }
    categories {
        text org_id PK
        bigint category_id PK
        text name "unique per company"
    }
    products {
        text org_id PK
        bigint product_id PK
        bigint category_id FK
        text name "unique per company"
        numeric list_price "today's price"
    }
    orders {
        text org_id PK
        text order_id PK "SO-0001"
        bigint customer_id FK
        date order_date
    }
    order_items {
        text org_id PK
        text order_id PK
        int line_no PK
        bigint product_id FK
        int quantity "greater than 0"
        numeric unit_price "price paid, kept on purpose"
    }
```

## How to run it

1. In `.dev.vars` (copy `.dev.vars.example`), set `DATABASE_URL` to the **step-05-try** branch.
2. `npm install`, then `npm run db:migrate` (try branch), then `npm test` (Worker tests) and `npm run test:sql` (SQL tests on the try branch).
3. For the live branch, create `.env.production` with `DATABASE_URL` for **step-05**, then `npm run db:migrate:prod` and `npm run db:seed:mine:prod -- --org <my company id>`.
4. `npx wrangler d1 create learn-mcp-auth-05` (paste the id into `wrangler.jsonc`), `npx wrangler d1 migrations apply learn-mcp-auth-05 --remote`, `npx wrangler secret put BETTER_AUTH_SECRET` (a new random string), `npx wrangler secret put DATABASE_URL` (the step-05 branch), then `npm run deploy`.

## In my words

_These are my own answers from the learning quizzes in my project thread. Claude only corrected the English and fixed technical mistakes, and kept my meaning._

**Tables and keys.** `orders.customer_id` is a foreign key. It points to the `customer_id` in the `customers` table. If I insert an order for a customer that does not exist, the database rejects it. We use a middle table (`order_items`) because of the many-to-many relationship between orders and products.

**The three anomalies of the flat spreadsheet.**

- _Update anomaly:_ a change is not made everywhere, only in some places. So the same customer ends up with two different cities.
- _Insert anomaly:_ some things cannot be added fully, so they stay left out. For example, a new product cannot be added until someone buys it.
- _Delete anomaly:_ when some orders are deleted, we lose the facts that only lived in those rows. The sheet forgets that the thing (for example a product) exists.

**First normal form (1NF).** There is one value per cell, and there are no repeating groups.

**Second normal form (2NF).** Every column depends on the whole key. So we move the columns that depend only on the order into the `orders` table, and the order lines keep only their own facts.

**Third normal form (3NF).** No column depends on another non-key column. For example, the customer's city depends on the customer. The fix is to make separate tables for customers, categories and products, and point to them with foreign keys.

**Why a new migration and not an edit.** We write a new migration instead of editing an old one, so that nothing breaks.

**Why the tools use fixed SQL.** The model cannot be tricked into running something like `DROP TABLE`, or into reading another company's rows. The values are sent separately from the SQL text, so they can never change what the query does.

## Problems I hit and how they were fixed (facts, not my reflection)

- **ChatGPT showed no tools.** I had entered the server address without `/mcp`. ChatGPT then sent its MCP calls to `/`, which the Worker answers with "Not found". `wrangler tail` showed the `POST /` lines. Re-adding the app with the full `.../mcp` URL fixed it. Before that I also simplified the tools' result schemas (no `z.record`, no `["string","null"]` type lists), in case ChatGPT rejected them; I could not prove that change was needed.
- **Sign-in database.** Step 05 has its own D1 (`learn-mcp-auth-05`) and its own `BETTER_AUTH_SECRET`. Sharing Step 04's D1 would not work: Better Auth encrypts its signing keys with the secret, a Worker secret cannot be read back, and changing it would break Step 04's live URL.
- **`npm install` certificate error** (`UNABLE_TO_VERIFY_LEAF_SIGNATURE`) fixed with `NODE_OPTIONS=--use-system-ca`; a half-installed `node_modules` (missing file inside `cloudflare`) fixed by deleting `node_modules` and reinstalling.
- **`wrangler d1 migrations apply --remote` returned an authentication error** right after the database was created; it worked after waiting and logging in again.

## Tests (run on my PC)

- `npm test`: 27 passed (Worker tests: tools, descriptions, annotations, input limits, every query runs with the caller's own company as `$1`, company ids smuggled into arguments are ignored, errors do not leak connection details).
- `npm run test:sql` (real Neon, `step-05-try` branch, each test rolled back): 21 passed (row counts after each normal form, no sales lost, company in every key, constraints, cross-company foreign key refused, the `unit_price` copy, ten questions, flat-vs-3NF anomalies, tenant isolation).
- `npm run db:migrate:prod` and `npm run db:seed:mine:prod` were run against the `step-05` branch; the live Worker answers from it in Claude and ChatGPT (`claude.png`, `chatgpt.png`).

## Reflection

**What was hard.** Turning a messy spreadsheet into clean tables without losing a sale, and some setup problems: ChatGPT showed no tools, `npm install` failed with a certificate error, and a remote D1 command refused to authenticate right after the database was made.

**How I got past it.** I split the work into numbered migrations for 1NF, 2NF and 3NF and tested the row counts after each one. `wrangler tail` showed ChatGPT calling `/` because I had left out `/mcp`. The certificate error went away with `NODE_OPTIONS=--use-system-ca`, and D1 worked after waiting and logging in again.

**What I'll learn next on my own.** How to read query plans and choose indexes, and how to change a live schema safely.
