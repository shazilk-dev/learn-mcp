# Releasing Stockroom Inventory: environments, checklist, rollout and rollback

This is the page I follow for every release. A shop runs its stock and its orders on this server, so a release has to be small, tested before it reaches them, and easy to undo.

## The two environments

One file, `cloudflare.config.ts`, builds both. `--mode staging` and `--mode production` choose which. Nothing is shared between them.

| | staging | production |
| --- | --- | --- |
| Cloudflare account | account 4 | account 4 |
| Worker | `learn-mcp-step-21-staging` | `learn-mcp-step-21` |
| Address | `https://learn-mcp-step-21-staging.akn-shazil-4.workers.dev` | `https://learn-mcp-step-21.akn-shazil-4.workers.dev` |
| D1 (sign-in data) | `learn-mcp-step-21-staging-auth` | `learn-mcp-step-21-auth` |
| Hyperdrive (caching off) | `learn-mcp-step-21-staging` | `learn-mcp-step-21` |
| Workflow (order clocks) | `learn-mcp-step-21-staging-purchase-orders` | `learn-mcp-step-21-purchase-orders` |
| Neon project `stockroom-inventory` (AWS Singapore) | branch `staging` | branch `production` (the root) |
| Worker secrets | its own `BETTER_AUTH_SECRET` and `CONFIRM_STATE_SECRET` | its own, different values |
| Data | the two demo shops, made up | the demo shops under real sign-in ids, treated as real |

Both are in one account because account 4 has room for exactly the 2 D1 databases and 2 Hyperdrive configs this needs (checked 2026-12-13), and a third account would add nothing for a single client. What keeps them apart is that no resource is shared: a token made by staging is signed with other keys and names another audience, so production refuses it.

No custom domain: production runs on its `workers.dev` address. Adding one later means setting `BETTER_AUTH_URL` to it, deploying, and everyone reconnecting (a token's audience is the server's address).

## The pipeline (`.github/workflows/step-21.yml`)

```
every push or pull request touching step 21:  test
push to main (no [skip deploy]):              test -> eval-gate -> deploy-staging -> [I approve] -> deploy-production
```

1. **test** (no secrets): architecture and security checks, typecheck, Worker tests (including the tool contract and the eval scorer), SQL tests and the end-to-end suite against a throwaway Postgres.
2. **eval-gate**: Claude Haiku is shown this build's tools (`evals/tools.json`, which `test/release.test.ts` proves is exactly what the server offers) and the 25 prompts. Below **22** blocks the release. About one US cent.
3. **deploy-staging**: migrate the staging branch, build once, deploy with `--prebuilt`, smoke test, then the **cross-tenant SQL suite against the staging branch** (every SQL test works in its own companies and rolls back or cleans up, so staging's data stays as it was).
4. **deploy-production**: waits for my approval in the `step-21-production` GitHub Environment, builds in production mode, deploys, smoke-tests.

CI never holds the Worker's secrets or production's database owner string. If the CI token leaks, an attacker can upload a Worker, but can't rewrite a shop's database.

## Database changes: expand, deploy, contract

A rollback changes the code, never the database. So every migration must work with the **old** and the **new** code:

1. **Expand** (release N): add the table or column, nullable or with a default. Migrations only add. Staging is migrated by CI. Production is migrated **by me, before I approve**: `npm run db:migrate:prod` (it prints the host first; I check it is the `production` branch's endpoint).
2. **Deploy** the code that uses it.
3. **Contract** (a later release): remove the old shape only when no version I might roll back to still reads it.

Migrations `0001` to `0006` are frozen from the first production run: a change is a new file.

D1 (sign-in data) migrations are applied by hand when there is one: `CLOUDFLARE_ACCOUNT_ID=<account 4> npx cf d1 migrations apply <database id> --dir migrations --local`, then without `--local`.

## Before a release: the checklist

- [ ] `npm test` (Worker, SQL and end-to-end), `npm run typecheck`, `npm run check:architecture`, `npm run check:security` pass on my machine
- [ ] `npm run evals:gate` passes (22 of 25 or better)
- [ ] Any new migration only adds, and has run on **staging first**
- [ ] CI `test`, `eval-gate` and `deploy-staging` are green for this commit, including the **smoke test** and the **cross-tenant suite on staging** (a leak stops the release)
- [ ] For a release that changes a tool or a screen, I tried that chat in claude.ai against staging
- [ ] Any change to `evals/tools.json` (a tool's name, input or output) is on purpose, and old fields are kept for one release
- [ ] Production migrations for this release are applied (`npm run db:migrate:prod`)
- [ ] I know the version id that is live **now** (`npm run smoke` prints it, or `npm run versions -- --worker learn-mcp-step-21`): that is my rollback target
- [ ] No secret changed in this release (a rollback past a secret change is refused unless forced, and I think twice)

## The release

1. Push to `main` without `[skip deploy]`.
2. Watch `test`, `eval-gate` and `deploy-staging` go green.
3. Approve `deploy-production` in GitHub (Actions → the run → **Review deployments**).

## After a release: checks

- [ ] `deploy-production`'s smoke test passed
- [ ] `/health` shows `"environment": "production"` and the new version id: `npm run smoke -- --url https://learn-mcp-step-21.akn-shazil-4.workers.dev --env production --version <new id>`
- [ ] One real tool call in claude.ai: "Which items are running low?" opens the stock table with Noor Traders' data
- [ ] The first hour in the dashboard (table below)

| Check | Where (`OBSERVABILITY.md`) | A reason to roll back |
| --- | --- | --- |
| Error rate | **Metrics**: errors / requests | clearly above the hour before |
| Tool failures | **Events**: `outcome = error` | any new `errorType`, or more than a few |
| Refusals that shouldn't happen | `mcp_request` with `status = 403`; 401s in **Metrics** | a jump (sign-in or scopes broke) |
| Slow tools | `event = tool_call` and `ms > 2000`; **Traces** `db.transaction` | twice as slow as before |
| Order clocks | `problem = order_clock_start_failed`, `workflow_stage` | clocks not starting |

## Gradual rollout (10 percent first)

For a risky release:

```bash
# 1. Upload the new version WITHOUT sending traffic to it. Prints its version id.
CLOUDFLARE_ACCOUNT_ID=<account 4> npx cf workers versions create --mode production --message "<what changed>"
# 2. See the versions (newest first) and which is live.
npm run versions -- --worker learn-mcp-step-21
# 3. 10 percent to the new version, 90 to the old.
npx cf workers deployments create --mode production --worker learn-mcp-step-21 --strategy percentage \
  --versions '[{"version_id":"<OLD>","percentage":90},{"version_id":"<NEW>","percentage":10}]'
# 4. Fine after 15 minutes? Everyone to the new one.
npx cf workers deployments create --mode production --worker learn-mcp-step-21 --strategy percentage \
  --versions '[{"version_id":"<NEW>","percentage":100}]'
```

## Rollback

Fastest, from GitHub: **Actions → step-21 rollback → Run workflow**, choose the environment, paste the earlier version id. Production needs my approval. It puts that version back at 100 percent, then runs the smoke test with `--version`, which fails unless exactly that version is live.

The same thing by hand:

```bash
npm run versions -- --worker learn-mcp-step-21             # 1. pick the last good version id
npx cf workers deployments create --mode production --worker learn-mcp-step-21 --strategy percentage \
  --versions '[{"version_id":"<GOOD>","percentage":100}]'  # 2. send all traffic to it
npm run smoke -- --url https://learn-mcp-step-21.akn-shazil-4.workers.dev --env production --version <GOOD>   # 3. prove it
```

Then fix the bug **through the pipeline** (a new commit, staging first), never by editing production.

What a rollback does **not** undo:
- a database migration (that is why migrations only add, so the old code still runs on the new schema);
- an order's clock (Workflow run) that already started: it keeps running on whatever code is live, and it reads only the order row, so an older version can still drive it;
- a stock movement, approval or delivery a person already recorded (those are business records, correct by themselves).

## Practice rollback

The practice run on staging, with its version ids, the commands and the smoke test output, is recorded in `NOTES.md` (Phase 7).

## Secrets and tokens

| Secret | Lives in | Set by |
| --- | --- | --- |
| `BETTER_AUTH_SECRET`, `CONFIRM_STATE_SECRET` | each Worker (different values per environment) | me: `cf workers secrets update <NAME> --mode <staging or production>` with `CLOUDFLARE_ACCOUNT_ID` set to account 4, pasting the value at the prompt |
| `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID` | GitHub Environments `step-21-staging` and `step-21-production` | me, once |
| `DATABASE_URL` (staging owner string) | GitHub Environment `step-21-staging` only, and my git-ignored `.env.staging` | me, once |
| `ANTHROPIC_API_KEY` | GitHub repository secret (eval-gate only), and my git-ignored `.dev.vars` | me, once; rotated after the bootcamp |
| Production owner string | `.env.production` on my laptop, git-ignored | never in CI |
| `app_connector` passwords | inside each Hyperdrive config only (set in the Neon SQL Editor, passed to Hyperdrive from the clipboard) | me |
