import { bindings, defineConfig, exports } from "cf/config";
// Importing the entry file this way (not as a path string) lets cf type
// `exports` in the code from what src/index.ts really exports.
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

// Step 21, Stockroom Inventory. Phase 7 turns this into two modes (staging and
// production, step 18's pattern) and fills in the real resource ids. Until then
// the ids below are PLACEHOLDERS: nothing here may be deployed.
//
// It lives in my fourth Cloudflare account (room for 2 more D1 databases and
// Hyperdrive configs, checked 2026-12-13). Nothing is shared with an earlier step.
//
// D1 migrations: cf has no `migrations_dir` setting. Apply them with
//   CLOUDFLARE_ACCOUNT_ID=<account> npx cf d1 migrations apply <database id> --dir migrations --local   (first)
//   CLOUDFLARE_ACCOUNT_ID=<account> npx cf d1 migrations apply <database id> --dir migrations           (remote)
const ENVIRONMENT = {
  accountId: "97d8e19e8ffe556f64b1b7b565484a93",
  // The account's workers.dev subdomain: the public address is <worker>.<subdomain>.workers.dev.
  subdomain: "akn-shazil-4",
  // Resource ids (not secrets). PLACEHOLDERS until Phase 7.
  d1Id: "00000000-0000-0000-0000-000000000000",
  // The Hyperdrive config holds the app_connector string of the Neon branch, caching off.
  hyperdriveId: "00000000000000000000000000000000",
};

export default defineConfig(() => {
  const e = ENVIRONMENT;
  const worker = "learn-mcp-step-21";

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
        ENVIRONMENT: bindings.text("production"),
        // The id of the Worker version that is answering, so a smoke test can prove it.
        VERSION: bindings.versionMetadata(),
        // Auth data ONLY (users, sessions, companies, OAuth clients).
        AUTH_DB: bindings.d1({ name: "learn-mcp-step-21-auth", id: e.d1Id }),
        // Business data: Neon through Hyperdrive.
        HYPERDRIVE: bindings.hyperdrive({ id: e.hyperdriveId }),
      },

      exports: {
        default: exports.worker(),
        // Phase 5: one clock per purchase order (src/order-workflow.ts). The
        // tools reach it through the Worker's own exports, so no binding is needed.
        PurchaseOrderWorkflow: exports.workflow({ name: "learn-mcp-step-21-purchase-orders" }),
      },
    },
  };
});
