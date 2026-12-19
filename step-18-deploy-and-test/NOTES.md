# Step 18 notes: Deploying and testing

Live server: https://learn-mcp-step-18.akn-shazil-3.workers.dev/mcp
Route: FDE Hackathon
Hours: build sessions 4.5 · at home 2 · total 6.5

Date built: 12 and 13 December 2026. Production is `learn-mcp-step-18` on my third Cloudflare account (`learn-mcp-3`). Staging is `learn-mcp-step-18-staging` on a fourth free account (`learn-mcp-4`), at `https://learn-mcp-step-18-staging.akn-shazil-4.workers.dev`. Neon branches `step-18` (production) and `step-18-staging`, in my project for steps 14 to 20 and in its enterprise project.

## What I built

Stockroom is going live with paying customers, so a release must be tested before it reaches them and easy to undo. No business feature changes in this step: the 33 tools are the same as in step 17. I built it with Claude as my coding partner.

- **Two environments from one file.** `cloudflare.config.ts` is a function of `--mode`. Staging and production have their own Worker, D1, KV, queues, Workflow, Hyperdrive configs, Neon branches and Worker secrets.
- **A pipeline that gates every release** (`.github/workflows/step-18.yml`): tests, then a tool-choice eval, then staging, then production only after I approve.
- **A one-click rollback** (`.github/workflows/step-18-rollback.yml`).
- **`/health` and `npm run smoke`**, so I can prove which version is live.
- **A tool contract test** (`test/release.test.ts`, `evals/tools.json`): a tool can't change by accident.
- **`RELEASE.md`** (release checklist, rollout, rollback, what to watch), **`TEST-PLAN.md`** (the client test plan) and **`CHANGELOG.md`**.
- **Architecture rule 8:** server code never writes a `workers.dev` address or an account id.

## How it works (in my words)

1. Every push runs the tests with no secrets.
2. A push to `main` also shows this build's tool definitions to a Claude model with 30 prompts. Fewer than 28 right choices stops the release.
3. CI then migrates staging, builds once, deploys that build, smoke-tests it and runs the cross-tenant SQL suite against the staging databases.
4. Production waits for my approval, then deploys and is smoke-tested.
5. `/health` answers with the environment and the Worker version id, and nothing about any company. After a rollback the smoke test fails unless exactly that version is live.

## Decisions I made

- **Staging is a different account.** A mistake or a leaked key there can't reach production, and account 3 stays under the free limit of 10 Hyperdrive configs.
- **CI never holds production's database password.** I run production migrations myself. A leaked CI token can upload a Worker, but it can't rewrite a customer's data with SQL.
- **No custom domain.** I have no domain on Cloudflare and did not buy one, so production is on `workers.dev`. `RELEASE.md` says how to add one, and that everyone would have to reconnect.
- **The CI eval reads the saved tool list.** CI can't sign in as a person. The contract test proves the file matches what the server offers.

## Evidence

**Pipeline** (`pipeline.png`): commit `a98421d`, all four jobs green: `test`, `eval-gate`, `deploy-staging`, `deploy-production`.

**Gradual rollout**, 12 December 2026, about 19:18 UTC, on production:

1. Version `600c008a` uploaded with no traffic (same code as the live `12568f2e`).
2. Split 90% `12568f2e` and 10% `600c008a`. 60 calls to `/health`: 58 answered by the old one, 2 by the new one.
3. 100% to `600c008a`. The first smoke test ran too early and failed on the version; a rerun passed.

**Rollback** (`rollback.png`): the GitHub workflow **step-18 rollback** put `12568f2e` back at 100%, and its smoke test passed with exactly that version. Production serves `12568f2e`.

**Evals** (Claude Haiku 5.5): the gate scored 30 of 30. A run against staging with my sign-in chose the right tool 29 of 30 times (it chose no tool for "I need to enter a new order") and passed 8 of 8 live read-only prompts. All my API use so far, steps 17 and 18, is $0.37.

## Client tests

On 12 and 13 December 2026, on production, the six chats of `TEST-PLAN.md`:

- **claude.ai**, run by me (company Shazil Traders, shared database).
- **ChatGPT**, run by my brother Abdullah (company Abdullah Enterprise, its own database).
- **Claude Desktop**, chat 1, run by me.

We saw no failure. The audit log shows all 33 tools completed for my company, and 32 for Abdullah's: `add_policy_document` reached its confirmation there and was not carried out. I pasted the prompts from the plan, some with the expected tool name in brackets, so this pass checks screens, confirmations and data, not which tool the model picks. The evals check that.

Of the plan's extra checks, I ran the smoke test (X5) and the check that each user sees only their own company (the two `-2` screenshots). I did not try X2 (a staging token on production), X3 (dark mode) or X4 (a removed member) by hand; X4 is covered by the automated tests.

## Tenant isolation

Staging and production share no database, secret or account. The cross-tenant suite runs in CI on every push against a throwaway Postgres, and in `deploy-staging` against the staging Neon branches, so a leak stops the release before production. In the apps, `claude-2.png` and `chatgpt-2.png` show the same server giving each signed-in user only their own company. No tool takes a company or user id.

## Real problems found, and how I fixed them

- **CI could not deploy** ("Authentication error"). My API token had a start date 18 days in the future. I found it with Cloudflare's token verify endpoint and cleared the date.
- **The eval gate stopped before its first question.** It compared my laptop's total spend with the one-run cap in CI. CI now counts only its own run.
- **Three cross-tenant tests failed on staging.** They were timeouts, not leaks: GitHub's runner is in the US and the database in Singapore. All three passed from my PC, and the staging job now allows 240 seconds per test.
- **The smoke test failed straight after a switch.** A new deployment takes some seconds to arrive everywhere. `npm run smoke -- --version` now waits up to a minute.
- **The enterprise company could not be created.** The new Neon branch, copied from step 17, still held the old company's `tenants` row for the same database. I deleted that one row from the step 18 production branches only.

## How to run it

`npm ci`, `npm run check:architecture`, `npm run check:security`, `npm run typecheck`, `npm run test:worker`. SQL and end-to-end tests need a throwaway Postgres with pgvector (see `.dev.vars.example`). `npm run smoke -- --url <server> --env staging|production` checks a live server. Releases go through GitHub (`RELEASE.md`).

## Screenshots

- `claude.png`: claude.ai, "How did we do in March?" with the sales chart, on production.
- `chatgpt.png`: the same question in ChatGPT.
- `claude-2.png` and `chatgpt-2.png`: "Which company am I working in?" for each user (email addresses cropped).
- `pipeline.png`: the full pipeline, green.
- `rollback.png`: the smoke test after the rollback.

## Verification

[VERIFICATION.md](VERIFICATION.md) has all four levels, rerun on **staging** as a release gate: CI checks and tests, a browser run in claude.ai on staging, and the business oracle on the staging branch (9 of 9 real cases match). I also added this gate to the release checklist in RELEASE.md. Claude wrote and ran the oracle queries for me, and the file says so.

## Reflection

- **What I learned:** a release is more than a deploy. It needs a second environment that shares nothing, a gate that can say no, and a way back that I have actually tried.
- **What was hard and how I got past it:** the pipeline failed one job at a time on its first run. I read the exact error each time, and checked the thing itself (the token, the timing, the test) before changing anything.
- **What I will learn next on my own:** alerts on error rate and slow tools, so a bad release tells me before a client does.
