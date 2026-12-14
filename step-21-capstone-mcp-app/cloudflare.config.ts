import { bindings, defineConfig, exports } from "cf/config";
// Importing the entry file this way (not as a path string) lets cf type
// `exports` in the code from what src/index.ts really exports.
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

// Step 21, Stockroom Inventory: ONE config file, TWO environments (step 18's
// pattern), chosen with `--mode`:
//
//   cf deploy --mode staging       learn-mcp-step-21-staging
//   cf deploy --mode production    learn-mcp-step-21 (the default when no mode is given)
//
// Everything that differs between the two lives in the ENVIRONMENTS table below
// and nowhere else (architecture rule 8). Nothing is shared: each has its own
// D1 database, Hyperdrive config, Neon branch, Workflow and secrets, so a
// staging test can never touch a real shop's data.
//
// Both live in my fourth Cloudflare account (room for 2 more D1 databases and
// 2 more Hyperdrive configs, checked 2026-12-13); the Neon project
// `stockroom-inventory` has a branch for each. Nothing is shared with an earlier step.
//
// Ids of zeros are PLACEHOLDERS until the resources are created in Phase 7.
// Nothing may be deployed while a placeholder is left.
//
// D1 migrations: cf has no `migrations_dir` setting. Apply them with
//   CLOUDFLARE_ACCOUNT_ID=<account> npx cf d1 migrations apply <database id> --dir migrations --local   (first)
//   CLOUDFLARE_ACCOUNT_ID=<account> npx cf d1 migrations apply <database id> --dir migrations           (remote)
interface Environment {
  accountId: string;
  // "-staging" on staging, so every name is plainly one or the other.
  suffix: string;
  // The account's workers.dev subdomain: the address is <worker>.<subdomain>.workers.dev.
  subdomain: string;
  // Resource ids (not secrets).
  d1Id: string;
  // Holds the app_connector string of THIS environment's Neon branch, caching off.
  hyperdriveId: string;
}

const ACCOUNT_4 = "97d8e19e8ffe556f64b1b7b565484a93";
const ENVIRONMENTS = {
  production: {
    accountId: ACCOUNT_4,
    suffix: "",
    subdomain: "akn-shazil-4",
    d1Id: "aee2ea13-a368-4308-ae33-1064ac1dbe42",
    hyperdriveId: "5f96ec4fdf81436ab94d22876d5ec2a8",
  },
  staging: {
    accountId: ACCOUNT_4,
    suffix: "-staging",
    subdomain: "akn-shazil-4",
    d1Id: "b94dd348-d117-41f5-9a82-cc827987ead7",
    hyperdriveId: "1a9d4814c6f94df2a79ed6215aacdcd4",
  },
} satisfies Record<string, Environment>;

// Anything that is not "staging" (no mode, "development" from `cf dev`, or
// "production") gets the production shape. `cf dev` and the tests use local
// copies of every resource, so this never touches production data.
export default defineConfig(({ mode }) => {
  const name = mode === "staging" ? "staging" : "production";
  const e: Environment = ENVIRONMENTS[name];
  const worker = `learn-mcp-step-21${e.suffix}`;

  return {
    accountId: e.accountId,
    worker: {
      name: worker,
      entrypoint,
      // Run next to the data (Neon in AWS Singapore).
      placement: { region: "aws:ap-southeast-1" },
      // The latest date the installed workerd (the local test runtime) accepts.
      // No nodejs_compat flag: Node.js compatibility is on by default from 2026-08-04.
      compatibilityDate: "2026-12-11",
      workersDev: true,
      // No per-version preview addresses: they would be more public URLs on the same bindings.
      previewUrls: false,
      observability: { enabled: true, logs: { enabled: true }, traces: { enabled: true, headSamplingRate: 1 } },

      env: {
        // Public address of this Worker: the OAuth "issuer", baked into tokens.
        // Local dev overrides it in .dev.vars. (Not a secret.)
        BETTER_AUTH_URL: bindings.text(`https://${worker}.${e.subdomain}.workers.dev`),
        // Which environment this is, written into /health and the logs.
        ENVIRONMENT: bindings.text(name),
        // The id of the Worker version that is answering, so a smoke test can prove it.
        VERSION: bindings.versionMetadata(),
        // Auth data ONLY (users, sessions, companies, OAuth clients).
        AUTH_DB: bindings.d1({ name: `learn-mcp-step-21${e.suffix}-auth`, id: e.d1Id }),
        // Business data: Neon through Hyperdrive.
        HYPERDRIVE: bindings.hyperdrive({ id: e.hyperdriveId }),
      },

      exports: {
        default: exports.worker(),
        // Phase 5: one clock per purchase order (src/order-workflow.ts). The
        // tools reach it through the Worker's own exports, so no binding is needed.
        PurchaseOrderWorkflow: exports.workflow({ name: `learn-mcp-step-21${e.suffix}-purchase-orders` }),
      },
    },
  };
});
