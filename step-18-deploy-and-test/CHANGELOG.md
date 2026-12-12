# Changelog

One entry per release of the Stockroom sales server. For each: what changed, whether any tool's name, input or output changed (a change there is also a diff in `evals/tools.json`), and whether a migration is involved.

## 1.0.0 (step 18): first release through staging and production

- **Added:** `staging` and `production` modes in `cloudflare.config.ts`; the CI pipeline in `.github/workflows/step-18.yml` (tests, an eval gate, staging, then production after approval); a one-click rollback workflow; `/health` (environment and Worker version, no sign-in, no company data); `npm run smoke`; the tool-contract test and `evals/tools.json`; architecture rule 8 (no address or account id outside the config).
- **Tools:** none changed. The 33 tools are exactly those of step 17.
- **Database:** no migration.
- **Behaviour:** none changed for users.
