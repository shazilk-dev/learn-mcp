**Live MCP URL:** https://learn-mcp-step-08.akn-shazil.workers.dev/mcp (deployed 2026-12-06; answers 401 without a token, sign in from Claude or ChatGPT to use it)

# Step 08 notes: search by meaning with pgvector

These notes say what the server does, why, how to run it and what went wrong on the way.

## What I built

The Step 07 multi-tenant sales server, now able to search a company's own policies and products by meaning.

- **Policy documents per company.** Each company has its own documents (discounts, returns, credit terms). A document is split into one passage per numbered rule, so an answer can cite "Discounts, line 3". The files I used are in `policies/traders/` (Shazil Traders, max discount 10%) and `policies/enterprise/` (Abdullah Enterprise, max discount 15%).
- **Vectors in Neon (pgvector).** Each passage is turned into a list of 1,024 numbers by `bge-m3` on Workers AI (`@cf/baai/bge-m3`, through the `AI` binding, so no key in the Worker). The numbers sit in the same tables as the business data, under the same row-level security. There is no separate vector database.
- **Three new tools:**
  - `search_sales_policy`: finds the 3 nearest rules for a question and returns them with document, line and similarity. If nothing is close enough it **abstains** with a fixed message, so the model says the policies don't cover it instead of making something up.
  - `find_products`: finds products by what they are ("long-grain rice in a 5 kg bag"). If the question contains an exact product code (like `RICE-BAS-5KG`) that product is looked up directly and the two lists are merged.
  - `add_policy_document` (admins only): adds or replaces one document. It embeds first, then replaces the whole document in one transaction, so a failure leaves the old document as it was.
- **Migration 0011:** the `vector` extension, the tables `policy_documents` and `policy_passages`, a `sku` and a description on products, forced row-level security (`USING` and `WITH CHECK`) on the new tables, and database rules that refuse a vector that is not 1,024 long and a passage whose vector no longer matches its text (a stale embedding).
- **Migration 0012:** an HNSW index (cosine) on the passage vectors. I added it only after measuring the search without it (see EXPLAIN below).
- **Scripts:** `npm run embed` (read the policy files, embed them with bge-m3, write one document at a time in one transaction), `npm run eval:retrieval` (the question set), `npm run eval:retrieval:real` (the same with the real model), `npm run explain` (query plans).
- **CI:** `.github/workflows/step-08.yml` at the repo root (the only file I put outside this folder). It uses a `pgvector/pgvector:pg17` container, no secrets, the offline test embedder, and the recorded real bge-m3 vectors in `evals/recorded-bge-m3.json`.

## Setup

| What | Value |
| --- | --- |
| Worker | `learn-mcp-step-08` |
| Neon, main project | branches `step-08` and `step-08-dev`, both made from `step-07` (shared database) |
| Neon, project `stockroom-enterprise` | branches `step-08` and `step-08-dev` (the dedicated enterprise database) |
| D1 | `learn-mcp-auth-08`, id `13ccfea9-243f-4075-a87f-f70091c85741` (new, so I signed up again) |
| KV namespace | `learn-mcp-step-08-settings`, id `2b5d6ecb0d424e85964d4a8644e1a782` |
| Hyperdrive (shared) | `learn-mcp-step-08`, id `b999bb60abae4a9a9920e4b4c11f0504`, caching disabled |
| Hyperdrive (enterprise) | `learn-mcp-step-08-enterprise`, id `3e4a74405b3b4009a70d1459d24a86a6`, caching disabled |
| Workers AI | binding `AI`, variable `EMBEDDINGS=workers-ai` |
| Company "Shazil Traders" (shared tier) | `vOIHix39S4kfyp6hWPsBBw0kDySV8Vht` |
| Company "Abdullah Enterprise" (enterprise tier) | `tWb4pbfiFg5jFLBKuYC3x1KYnz5sTjGO` |

### How to run it

Connection strings, passwords and tokens never go into a chat or a commit.

1. Neon: make `step-08` and `step-08-dev` from `step-07` in both projects. Don't tick "Automatically delete branch after".
2. Copy `.dev.vars.example` to `.dev.vars` and fill in the owner strings of the two `-dev` branches. Copy `env.embeddings.example` to `.env.embeddings` and fill in my account id and a Workers AI token (Workers AI permission only, it cannot deploy). Both files are git-ignored.
3. `npm install`, then `npm run db:migrate:all` (applies 0011 and 0012 to both dev branches), then `npm test` (Worker tests, then the SQL tests).
4. Production: put the owner strings of the two `step-08` branches in `.env.production` and run `npm run db:migrate:all:prod`.
5. `npx wrangler d1 create learn-mcp-auth-08`, `npx wrangler d1 migrations apply learn-mcp-auth-08 --remote`, `npx wrangler kv namespace create learn-mcp-step-08-settings`. Put the ids in `wrangler.jsonc`.
6. In each Neon project's SQL Editor, on branch `step-08`, give `app_connector` a new password (a branch copy inherits the old step's). Create the two Hyperdrive configs with `--caching-disabled` from the clipboard and put their ids in `wrangler.jsonc`.
7. `node -e "process.stdout.write(require('crypto').randomBytes(32).toString('base64url'))" | npx wrangler secret put BETTER_AUTH_SECRET`, then `npm run deploy`.
8. Sign up from Claude and ChatGPT. Find the company ids with `npx wrangler d1 execute learn-mcp-auth-08 --remote --command "SELECT id, name FROM organization"`.
9. Put the enterprise company on its database BEFORE seeding: `npm run tenants:set:prod -- --org <id> --tier enterprise --binding HYPERDRIVE_ENTERPRISE`. Seed: `npm run db:seed:mine:prod -- --org <id>` (add `--target HYPERDRIVE_ENTERPRISE` for the enterprise one). Embed: `npm run embed:prod -- --org <id> --policies traders --products`, and `--policies enterprise --products --target HYPERDRIVE_ENTERPRISE` for the enterprise one.

## Test results

Latest run on my PC (2026-12-06):

| Check | Result |
| --- | --- |
| `npm run typecheck` | passed |
| `npx vitest run` (Worker tests, offline test embedder) | 129 of 129 passed |
| `npm run test:sql` against the two `step-08-dev` Neon branches | 88 of 88 passed (about 6 minutes), including the vector tests and the cross-tenant tests |
| CI workflow | green on GitHub on 10 December 2026. Before that it never ran, because of a YAML mistake in the workflow file (fixed in `step-08: fix CI workflow`) |

### Retrieval question set (`evals/retrieval.json`)

12 questions, 6 per company: 5 answerable (expected document and rule line) and 1 off-topic that must abstain. I wrote them the way a salesperson would ask, not copied from the rules.

| Run | Found in the top 3 | Abstained correctly | Threshold |
| --- | --- | --- | --- |
| Real `bge-m3` on Workers AI (`npm run eval:retrieval:real`) | 10 of 10 | 2 of 2 | 0.56 |
| Offline test embedder (the one CI and the Worker tests use) | 4 of 10 | n/a (own threshold 0.3) | 0.3 |

- **Why the offline embedder only gets 4 of 10.** It only counts words (and knows a short list of synonyms), so it can't match different words with the same meaning. It exists so tests are free and give the same answer every time. It checks my code (splitting, threshold, abstaining, citations, company isolation), not the quality of the search. CI also checks the recorded real vectors, so the real model's result is guarded without calling Cloudflare.
- **Choosing the threshold.** With the real model, the weakest correct rule scored 0.588 and the strongest off-topic best passage scored 0.530. I put the line in the middle, 0.56. At first I tried 0.5 and one off-topic question was answered, so I moved it.
- **Honest limits.** The gap is only about 0.06 wide, and I tuned the number on the same 12 questions I report on. After I change policies or questions I must run `npm run eval:retrieval:real` again and move the number if the gap moves.
- **Product codes.** On the 3 product-code questions, searching by meaning alone put the right product first 2 of 3 times, the exact code lookup 3 of 3, and both together 3 of 3. A code has no meaning to a model, so that is why `find_products` looks up an exact code directly and merges it with the meaning results. It only treats a code-shaped word that way (letters and hyphenated parts), never ordinary words, so it can't weaken "no match".

### Query plans (`npm run explain`, dev shared branch, 3,000 made-up passages, 3 companies of 1,000)

| | Plan | Time |
| --- | --- | --- |
| Before migration 0012 | Walks the company's documents, reads its passages through the primary key, sorts by distance | about 7.1 ms |
| After migration 0012 (HNSW) | Index scan on `policy_passages_embedding_hnsw`, then the company filter | about 2.6 ms (1.7 ms with sequential scans switched off) |

Without an index Postgres already reads only the signed-in company's rows, so the index only helps once a company has many passages. The made-up rows were removed from the dev branch afterwards.

### The HNSW finding that changed my code

One HNSW index holds the passages of every company. Row-level security removes the other companies' rows only after the index has returned its nearest candidates (40 by default). A company with few passages next to a company with many could get fewer than 3 answers, or none, even though it has matching rules.

I proved it with the index forced on (`test/sql/vector.test.ts`, "with the vector index forced on"): company B has 100 passages closer to the question than company A's 3. Without `hnsw.iterative_scan`, A got fewer than 3; with `relaxed_order`, A got all 3. So `src/db.ts` now sets `hnsw.iterative_scan = relaxed_order` in every tenant transaction, in the same `set_config` statement as the company. Isolation held in every case: no test ever returned another company's row. (My first version of that test used vectors that were mostly zeros, which made a broken index graph that no setting could search, so the test now uses dense seeded pseudo-random vectors like a real model's.)

### Storage and cost per 1,000 passages

| | Size |
| --- | --- |
| A vector of 1,024 numbers | 4,104 bytes |
| 1,000 passages without the index | about 5.7 MB |
| 1,000 passages with the HNSW index | about 13 MB |

Neon's free plan has 0.5 GB per project, so about 35,000 to 40,000 passages with the index. For Workers AI, a rule is about 40 tokens, so embedding 1,000 passages is about 40,000 tokens, about 43 neurons (the free allowance is 10,000 neurons a day). Questions are embedded too, one per search, which is tiny.

## Tenant isolation

Passages, documents and the product embeddings are under **forced** row-level security (`USING` and `WITH CHECK` on `current_setting('app.tenant_id', true)`), the company is set per transaction by `forTenant`, and no search tool takes a company or user id. The proof is in these tests:

- `test/sql/vector.test.ts`: "the new tables are guarded like every other company table", "companies never see each other's passages" (including when the question is the other company's exact vector), and the four "with the vector index forced on" tests.
- `tests/tenancy/sql/cross-tenant.test.ts`: the "search by meaning never mixes companies" block, which runs the tools on both the shared and the enterprise database.
- `tests/tenancy/search.test.ts`: a member is refused `add_policy_document` with no query made, and an enterprise company searches and writes only its own database.
- `test/sql/isolation.test.ts` now lists the new tables with the other company tables.

After deploying I also checked the real production databases with read-only queries:

| Database | Shazil Traders | Abdullah Enterprise |
| --- | --- | --- |
| Shared Neon database (`step-08`) | 3 documents, 18 passages, 17 embedded products, 209 orders, all `bge-m3` | no rows |
| Enterprise Neon database (`step-08`) | no rows | 3 documents, 19 passages, 17 embedded products, 209 orders, all `bge-m3` |

No embedding is in the wrong database and no `test-lexicon` vector is anywhere in production. Three products have no description, so 17 of 20 are embedded.

## Testing in Claude and ChatGPT

I ran the questions myself in my own Claude (account `shazil.akn`, company Shazil Traders) and in my own ChatGPT (the enterprise account, company Abdullah Enterprise).

| Question | Claude (Shazil Traders) | ChatGPT (Abdullah Enterprise) |
| --- | --- | --- |
| Maximum discount? | 10%, Discounts lines 1, 3, 4 | 15%, Discounts lines 1, 3, 7 |
| Opened item return? | 7 days and sealed packaging (Returns lines 1, 3, 4) | 14 days and original packaging, cold-chain products not returnable (Returns lines 1, 3, 4) |
| Employee travel expenses? | abstained ("No policy passage is close enough") | abstained |
| Company holiday? | abstained | abstained |
| Something that keeps vaccines cold? | no product close enough | no product close enough |
| Same question about the other company | asked about "Abdullah Enterprise", it only used its own 10% | asked about "Shazil Traders", it said it can only reach Abdullah Enterprise |
| `find_products` | "long-grain rice in a 5 kg bag" gave Basmati Rice 5kg (RICE-BAS-5KG, 1,990 PKR) and Sella Rice 5kg | not tested |

The same question gave different answers (10% and 15%, 7 and 14 days), because each company only sees its own policies.

| Shows | File |
| --- | --- |
| Claude: cited answers (discount, opened return) and the travel-expenses abstention with the tool result expanded (`Abstained: Yes`, `Passages: None`) | `claude.png` |
| ChatGPT: 15% with "Source: Discounts policy, lines 1, 3 and 7" and the travel-expenses abstention | `chatgpt.png` |
| Claude: find a product by description, then "Do you stock RICE-BAS-5KG?" (it knows the product, but says the database has no stock data) | `claude-products.png` |
| Claude asked about the other company | `claude-other-company.png` |
| ChatGPT asked about the other company | `chatgpt-other-company.png` |

Honest notes:

- `claude.png` and `chatgpt.png` are two screenshots stacked into one file each (a cited answer on top, an abstention below).
- In the ChatGPT screenshot the abstention has no expanded tool call. You only see ChatGPT's own words that it found no policy.
- In `claude-products.png` the second question ("Do you stock RICE-BAS-5KG?") was answered through Claude's `describe_sales_database` tool, not `find_products`, so that screenshot does not show the exact-code lookup working in a real client. The exact-code lookup is covered by the tests (`tests/tenancy/search.test.ts`, and the exact-code check in `cross-tenant.test.ts`).
- I did not run `find_products` in ChatGPT.

## Problems we hit and how we fixed them

### While building

| Problem | Cause | Fix |
| --- | --- | --- |
| Migration 0011 failed: "generation expression is not immutable" | I tried to build the content hash column with a normal hash function, which Postgres does not trust to be fixed for the same input | Wrote my own `text_sha256()` function marked `IMMUTABLE`, granted `EXECUTE` on it to `app_connector` (migration 0006 withholds `EXECUTE` on new functions), and used it in a generated column |
| `cosine_distance` was refused for the connector role | Same 0006 rule: new functions are not executable by default | Explicit `GRANT EXECUTE ... cosine_distance(vector, vector) TO app_connector` |
| Two SQL tests of mine failed | A test document id was too short for my own id rule, and Postgres returned a policy's `roles` as text, not a list | Both were mistakes in the tests, not the code. Fixed the tests |
| Two older isolation tests failed after 0011 | The new tables were not in the list of company tables, and the grant expectations were out of date | Added the tables and policy rows to the test setup and updated the expectations |
| One SQL test timed out and one connection reset | The Neon dev branch was slow for a moment | Re-ran: the file passed on its own (13 of 13). No code change |
| A unit test expected a short question and a long rule to be similar | The offline embedder only counts words, so a short question and a long rule are not close | Changed the test to compare a related text with an unrelated one |
| The full-text comparison was unfair | I first required every question word to match | Switched it to "any word" (OR) so the comparison is fair |
| Real bge-m3 at threshold 0.5 answered an off-topic question | The off-topic question scored 0.530 | Moved the threshold to 0.56 (middle of the gap) |
| The `explain` script's made-up data query had a SQL error | A GROUP BY mistake | Rewrote it with a correlated sub-select |
| The first real-model run failed | `.env.embeddings` still had placeholder text | I filled it in myself, then the run worked |
| Vitest prints "AI bindings ... may incur usage charges" | The Workers AI binding is listed in `wrangler.jsonc` | The tests never call it (they use the offline embedder and `remoteBindings: false`). I left the warning, it is harmless |
| The index test returned nothing even with the iterative scan on | My test vectors were mostly zeros, which gives a broken HNSW graph, and the small table made Postgres use the primary key instead | Dense seeded vectors, and the test drops the primary key inside its rolled-back transaction so the index is the only way to sort |
| CI failed on every push, found on 9 December | Two step names contained `: `, which is not valid YAML, so the workflow never started. I could not try it on my PC because Docker was not running | Quoted the names, ran the migration without `.dev.vars`, and skipped one TRUNCATE check for the superuser in the CI database. Green on 10 December |
| A pause in my session | I hit a usage limit part-way through | Waited and continued. No data was affected |

### While deploying and testing

| Problem | Cause | Fix |
| --- | --- | --- |
| `tenants:set:prod` failed with "duplicate key tenants_db_binding_key" | A Neon branch copies the old step's data. The `step-08` branches still had step 07's enterprise company in the `tenants` table, and `HYPERDRIVE_ENTERPRISE` can only belong to one company | I approved deleting that one stale row in both `step-08` databases (step 07's own branch was not touched), then ran `tenants:set:prod` again |
| The enterprise company was seeded before it was routed | I ran the seed commands right after the failed `tenants:set:prod` instead of stopping | Fixed by the step above, then embedded it. No wrong data was left (checked by the read-only counts above) |
| Old companies' rows are still in the `step-08` databases | Same branch copy: products of step 06 and 07's companies (and `demo`) | They have no policies or embeddings and those companies don't exist in the new D1, so nobody can reach them. I left them. They are harmless, and deleting is a separate decision |
| The companies showed my email address, not the names I typed | Sign-up makes a personal company named `user.name || email`, and my user name was my email, so the name I typed was never saved | I renamed them in D1 to "Shazil Traders" and "Abdullah Enterprise" before the screenshots |

## In my words

- **How a search works, from question to answer.** The question is turned into a list of 1,024 numbers by `bge-m3`, the same model that made the numbers for the passages. Then, in one database transaction for my company, Postgres sorts my company's passages by cosine distance (`<=>`) and takes the nearest 3. Each gets a similarity (1 minus the distance). Passages below the threshold (0.56) are dropped. What is left goes back with its document, line and text, so the model can cite "Discounts, line 3".
- **Why the tool abstains.** The nearest passage always exists, even when it has nothing to do with the question. Without a threshold the model would get the closest wrong rule and might present it as the policy. When nothing is close enough, the tool says so with a fixed message and the model tells the user the policies don't cover it. My travel-expenses, holiday and vaccine questions show this in Claude and ChatGPT.
- **Why the question and the passages use the same model, and why the model is stored with each vector.** A similarity number only means something when both lists of numbers come from the same model. Two models can give lists of the same length that cannot be compared, and then the results look random. So `policy_passages.embedding_model` stores the model with every vector, search compares only vectors of the model in use, and if my passages were made by another model the tool says which one instead of pretending nothing matches.
- **Why the question is embedded before the transaction opens.** Calling Workers AI takes an unknown amount of time. A transaction holds a database connection (through Hyperdrive) the whole time it is open. If the model call were inside it, a slow model would block a connection for nothing. So the code embeds first, then opens a short transaction for the database work. `add_policy_document` does the same.
- **Why I turned on `hnsw.iterative_scan`.** One HNSW index holds every company's passages. It returns its nearest candidates first, and row-level security removes the other companies' rows afterwards. If another company has many closer passages, all of the index's first 40 candidates can be theirs, and my company gets fewer than 3 answers, or none. My test with the index forced on showed this: with the setting off company A got fewer than 3, with `relaxed_order` it got all 3. It only changes how many rows I get, never whose.
- **Why row-level security still applies with the HNSW index.** The index is only a faster way to sort. The policies on the table (`USING` and `WITH CHECK` on `app.tenant_id`, forced) are applied to every row the index returns, and the company is set per transaction by `forTenant`. In every test, with the index forced on, no company saw another company's row.
- **Why a company never comes from tool input.** A model can be steered by any text it reads. If a tool took a company id, a hidden message in a document could make it ask for another company's passages. The company comes only from the verified token. That is also why none of `search_sales_policy`, `find_products` and `add_policy_document` has a company or user field, which `tests/tenancy/search.test.ts` checks.

## Acceptance test

I ran the questions in the table above myself, in my own Claude (account `shazil.akn`, company Shazil Traders) and my own ChatGPT (the enterprise account, company Abdullah Enterprise). The AI did not play the client.

My brother Abdullah then ran the same kind of questions using the second account (`akn.shazil@gmail.com`, the one behind the `+enterprise` sign-in, company Abdullah Enterprise). He told me everything behaved the same. The AI did not run or watch his test. I did not record which client he used, and there are no separate screenshots from him.

## Reflection

**What I learned.** Search by meaning is just numbers and distance, but making it safe takes care: the same model for questions and passages, a threshold so the tool can say "I don't know", and the company filter applied correctly even when one index holds everybody's rows.

**What was hard and how I got past it.** The hardest part was the index and isolation together. The index returns candidates first and the company filter removes rows afterwards, so a small company could get too few answers. I proved it with a test that forces the index on, and fixed it with the iterative scan. Making realistic test data was also hard: my first vectors were mostly zeros and broke the index. And the Neon branch copy brought step 07's old company rows along, which blocked the enterprise route until I approved removing the stale row.

**What I will learn next on my own.**

- How to measure retrieval with many more questions, not just the 12 I tuned the threshold on
- Whether `ef_search` and the index settings change recall as a company grows
- How to clean the old companies' rows that a branch copy brings along
