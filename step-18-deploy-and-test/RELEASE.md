# Releasing Stockroom: environments, the pipeline, rollout and rollback

This is the page I follow for every release. I wrote it for Stockroom's sales server (steps 1 to 18). A customer pays for this server, so a release has to be small, tested before it reaches them, and easy to undo.

## The two environments

One file, `cloudflare.config.ts`, builds both. `cf deploy --mode staging` and `cf deploy --mode production` choose which. Nothing is shared between them.

| | staging | production |
| --- | --- | --- |
| Cloudflare account | account 4 (`learn-mcp-4`) | account 3 (`learn-mcp-3`) |
| Worker | `learn-mcp-step-18-staging` | `learn-mcp-step-18` |
| Address | `https://learn-mcp-step-18-staging.akn-shazil-4.workers.dev` | `https://learn-mcp-step-18.akn-shazil-3.workers.dev` |
| D1 (sign-in data) | `learn-mcp-step-18-staging-auth` | `learn-mcp-step-18-auth` |
| KV (settings cache) | its own namespace | its own namespace |
| Queues, Workflow | `learn-mcp-step-18-staging-...` | `learn-mcp-step-18-...` |
| Hyperdrive | 2 configs, caching off | 2 configs, caching off |
| Neon | branch `step-18-staging` in each project (its own endpoint and data) | branch `step-18` in each project |
| Worker secrets | its own `BETTER_AUTH_SECRET` and `CONFIRM_STATE_SECRET` | its own, different values |
| Data | made-up only | made-up only (this is a bootcamp), treated as real |

Why staging is a different **account**: a mistake or a leaked key there cannot reach production, and account 3 stays under the free plan's limit of 10 Hyperdrive configs.

Why different secrets: Better Auth encrypts its signing keys with `BETTER_AUTH_SECRET`, so a token made in staging is worthless in production: the two servers sign with different keys and name different audiences. I have not tried it by hand (test X2 in `TEST-PLAN.md`).

**Custom domain: not used.** I have no domain on Cloudflare and I will not buy one for the bootcamp. Production runs on its `workers.dev` address. To add a domain later: attach it to the production Worker in the dashboard, set `BETTER_AUTH_URL` to it in the `production` entry of `cloudflare.config.ts`, deploy, and have everyone reconnect. A token's audience is the server's address, so tokens made for the old address stop working (this is practice question 8).

## The pipeline (`.github/workflows/step-18.yml`)

```
every push / pull request:  test
push to main only:          test -> eval-gate -> deploy-staging -> [a person approves] -> deploy-production
```

1. **test** (no secrets): architecture check, security checks, typecheck, Worker tests (including the tool-contract test), SQL tests and end-to-end cross-tenant tests against a throwaway Postgres, and the retrieval evals.
2. **eval-gate**: the Claude API (Haiku 5.5, about one US cent) is shown this build's tool definitions and 30 prompts. Fewer than **28** right tool choices blocks the release. CI cannot sign in as a person, so it reads `evals/tools.json`, which `test/release.test.ts` proves is exactly what the server offers. The full run against a live server (with sign-in and the live connector part) is run by hand against staging before approving production: `npm run evals -- --url <staging server>`.
3. **deploy-staging**: migrate the staging databases, `cf build --mode staging` once, `cf deploy --prebuilt --mode staging --no-provision`, then `npm run smoke` against staging and the **cross-tenant SQL suite against the staging Neon branches**.
4. **deploy-production**: waits for approval (the `production` GitHub Environment has me as a required reviewer), builds in production mode, deploys with `--prebuilt`, and smoke-tests production.

CI never holds: the Worker's secrets (set by hand with `cf workers secrets update`), or production's database owner string (production migrations are run by me, below). That is a decision about least privilege: if the CI token leaks, the attacker can upload a Worker to one account but cannot rewrite a customer's database.

## Versioning and the changelog

- Every deploy is a Worker **version** with an id. CI writes the git commit into the version's message (`--message`), so any version id maps to a commit.
- `/health` returns `environment` and `version` (no sign-in, no company data). `npm run smoke` prints it, so after a deploy or a rollback I can prove which version is serving.
- `CHANGELOG.md` has one entry per release: what changed, and whether a tool's name, input or output changed. A tool change is also a visible diff in `evals/tools.json` (the test fails until it is updated on purpose), which stops an accidental change that would break saved prompts (practice question 6). If a field must be renamed, keep the old one for a release and say so in the changelog.

## Database changes: expand, deploy, contract

A rollback changes the code but never the database. So a migration must work with the **old** and the **new** code:

1. **Expand** (release N): add the column or table, nullable or with a default. Migrations only add. Run on staging by CI. Run on production **by me, before approving the release**: `npm run db:migrate:all:prod` (uses `.env.production`; I read the plan it prints first).
2. **Deploy** the code that uses it.
3. **Contract** (release N+1 or later): remove the old column only after no version I might roll back to still reads it.

D1 (sign-in data) migrations are applied by hand when there is one: `CLOUDFLARE_ACCOUNT_ID=<account> npx cf d1 migrations apply <database id> --dir migrations --local`, then without `--local`. Step 18 added none.

## Before I approve production: the release checklist

- [ ] CI `test`, `eval-gate` and `deploy-staging` are green for this commit
- [ ] The staging cross-tenant suite ran in `deploy-staging` and passed (a leak stops the release)
- [ ] For a release that changes a tool or a screen, I ran that chat of `TEST-PLAN.md` in claude.ai on staging
- [ ] **Verification gate** ([Agentic Application Verification](../docs/agentic-app-verification.md)): I reran the business oracle on staging (`node --env-file=.env.staging` with `verification/oracle.sql`, read-only) and compared it with the staging tools, reran the browser check on staging, and updated `VERIFICATION.md` for this commit. Any real mismatch stops the release
- [ ] `CHANGELOG.md` is updated, and any change to a tool is on purpose
- [ ] Migrations for this release are expand-only, and already applied to production
- [ ] I know the version id that is live **now** (`npm run smoke` or `npm run versions`): that is my rollback target
- [ ] No Durable Object class is added, renamed or removed in this release, or I accept that rollback will be refused (a class change blocks rollback until it is undone)
- [ ] No secret changed in this release (a rollback after a secret change is blocked unless I pass `--bypass-deployment-checks`, and I think twice before I do)

## Gradual rollout (10 percent first)

For a risky release I do not send everyone to the new code at once. `cf` has no `cf rollout` shortcut; the steps are:

```bash
# 1. Upload the new version WITHOUT sending traffic to it. Prints its version id.
CLOUDFLARE_ACCOUNT_ID=<production account> npx cf workers versions create --mode production --message "release 1.1: <what>"

# 2. See the versions (newest first) and which is live.
npm run versions -- --worker learn-mcp-step-18

# 3. Send 10 percent to the new version and 90 percent to the old one.
npx cf workers deployments create --mode production --worker learn-mcp-step-18 --strategy percentage \
  --versions '[{"version_id":"<OLD>","percentage":90},{"version_id":"<NEW>","percentage":10}]'

# 4. Watch (next section). Fine after 15 minutes? Send everyone to the new one:
npx cf workers deployments create --mode production --worker learn-mcp-step-18 --strategy percentage \
  --versions '[{"version_id":"<NEW>","percentage":100}]'
```

A new deployment takes a few seconds to reach every Cloudflare location. In my practice rollout the smoke test ran straight after the switch and still saw the old version, so `npm run smoke -- --version <id>` now waits up to a minute for it.

Limits I accept: only the last 100 versions can be used, and Durable Objects run **one** version of their class at a time, so a release that changes a Durable Object's code is not a good fit for a gradual rollout.

## Rollback

Fastest, from GitHub: **Actions → step-18 rollback → Run workflow**, paste the earlier version id. It needs my approval like a deploy, puts that version back at 100 percent, and then runs the smoke test **with `--version`**, which fails unless exactly that version is live.

The same thing by hand:

```bash
npm run versions -- --worker learn-mcp-step-18          # pick the last good version id
npx cf workers deployments create --mode production --worker learn-mcp-step-18 --strategy percentage \
  --versions '[{"version_id":"<GOOD>","percentage":100}]'
npm run smoke -- --url https://learn-mcp-step-18.akn-shazil-3.workers.dev --env production --version <GOOD>
```

Then fix the bug **through the pipeline** (a new commit, staging first), never by editing production.

A rollback does **not** undo a database migration, a queue message already sent, or a Workflow run already started. That is why migrations only add.

## What I watch for the first hour after a release

Cloudflare dashboard, **Workers & Pages → learn-mcp-step-18** (see `OBSERVABILITY.md`):

| Check | Where | A reason to roll back |
| --- | --- | --- |
| Error rate | **Metrics**: errors / requests | clearly above the hour before the release |
| Tool failures | **Observability → Events**: `outcome = error` | any new `errorType`, or more than a few |
| Refusals that should not happen | `mcp_request` with `status = 403` or `401` | a jump (sign-in or scope broke) |
| Slow tools | `event = tool_call` and `ms > 2000`; **Traces** `db.transaction` | tools twice as slow as before |
| Routing | `problem = routing_unavailable` | any: a company cannot reach its database |
| Background work | `queue_message` `outcome = gave_up`, `workflow_stage` | imports or reports stopping |

Every line also carries `environment`, so staging noise never looks like production.

## Practice rollback

The practice run, with its version ids, the commands and the smoke test output, is recorded in `NOTES.md`.

## Secrets and tokens

| Secret | Lives in | Set by |
| --- | --- | --- |
| `BETTER_AUTH_SECRET`, `CONFIRM_STATE_SECRET` | each Worker (per environment) | me, with `cf workers secrets update <NAME> --worker <that environment's Worker name>`, with `CLOUDFLARE_ACCOUNT_ID` set to its account, pasting the value at the prompt |
| `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID` | GitHub Environment `staging` and `production` (one token for each account, scoped to that account only) | me, once |
| `DATABASE_URL`, `DATABASE_URL_ENTERPRISE` (staging owner strings) | GitHub Environment `staging` only | me, once |
| `ANTHROPIC_API_KEY` | GitHub repository secret, used only by `eval-gate` | me, once; I rotate it after the bootcamp |
| Production database owner strings | `.env.production` on my laptop, git-ignored | never in CI |

The API token's permissions: Workers Scripts, Workers KV Storage, D1, Queues and Hyperdrive, all **Edit**, on the one account it belongs to. Nothing at the user or zone level.
