import { bindings, defineConfig, exports, triggers } from "cf/config";
// Importing the entry file this way (not as a path string) lets cf type
// `exports` in the code from what src/index.ts really exports.
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

// Step 20 has ONE environment. Step 18 practised staging and releases; this step
// adds a feature, so it keeps a single Worker (learn-mcp-step-20) with its own D1,
// KV, queues, Workflow, Hyperdrive configs and Neon branch. Nothing is shared with
// an earlier step.
//
// It lives in my fourth Cloudflare account because account 3 is near the free
// plan's limit of 10 Hyperdrive configs.
//
// D1 migrations: cf has no `migrations_dir` setting. Apply them with
//   CLOUDFLARE_ACCOUNT_ID=<account> npx cf d1 migrations apply <database id> --dir migrations --local   (first)
//   CLOUDFLARE_ACCOUNT_ID=<account> npx cf d1 migrations apply <database id> --dir migrations           (remote)
const ENVIRONMENT = {
  accountId: "97d8e19e8ffe556f64b1b7b565484a93",
  // The account's workers.dev subdomain: the public address is <worker>.<subdomain>.workers.dev.
  subdomain: "akn-shazil-4",
  // Resource ids (not secrets).
  d1Id: "9fc65e87-b69a-42a6-8666-06f8cd15f0b4",
  kvId: "0ebd8fe337d548f683c725a6b287512c",
  // The shared database, and the enterprise company's own database. Each Hyperdrive
  // config holds the app_connector string of this step's Neon branch, caching off.
  hyperdriveId: "d787891579a44a2f8e4a346d45f6eab6",
  hyperdriveEnterpriseId: "b9f6c88f310f4eaeba79e46841e8ba39",
};

export default defineConfig(() => {
  const e = ENVIRONMENT;
  const worker = "learn-mcp-step-20";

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
        // "workers-ai" (bge-m3) here; the tests override it with "test" (offline).
        EMBEDDINGS: bindings.text("workers-ai"),
        // Step 20: "off" for a ChatGPT directory listing, which may not sell or
        // promote a subscription: limits stay, upgrade links and tool go.
        UPGRADE_LINKS: bindings.text("on" as "on" | "off"),
        AI: bindings.ai({}),
        // Auth data ONLY (users, sessions, companies, OAuth clients).
        AUTH_DB: bindings.d1({ name: "learn-mcp-step-20-auth", id: e.d1Id }),
        ORDER_IMPORTS: bindings.queue({ name: "learn-mcp-step-20-order-imports" }),
        EVENTS: bindings.queue({ name: "learn-mcp-step-20-events" }),
        // Business data: Neon through Hyperdrive.
        HYPERDRIVE: bindings.hyperdrive({ id: e.hyperdriveId }),
        HYPERDRIVE_ENTERPRISE: bindings.hyperdrive({ id: e.hyperdriveEnterpriseId }),
        // Cache only: org:<orgId>:settings and org:<orgId>:route.
        SETTINGS_KV: bindings.kv({ id: e.kvId }),
      },

      exports: {
        default: exports.worker(),
        UserState: exports.durableObject({ storage: "sqlite" }),
        CompanyEvents: exports.durableObject({ storage: "sqlite" }),
        UsageMeter: exports.durableObject({ storage: "sqlite" }),
        SalesReportWorkflow: exports.workflow({ name: "learn-mcp-step-20-sales-reports" }),
      },

      triggers: [
        // One consumer at a time: imports share the company's order counter.
        triggers.queue({
          name: "learn-mcp-step-20-order-imports",
          maxBatchSize: 5,
          maxBatchTimeout: 5,
          maxRetries: 3,
          maxConcurrency: 1,
          deadLetterQueue: "learn-mcp-step-20-order-imports-dlq",
        }),
        triggers.queue({ name: "learn-mcp-step-20-order-imports-dlq", maxBatchSize: 5, maxBatchTimeout: 5, maxRetries: 10 }),
        triggers.queue({
          name: "learn-mcp-step-20-events",
          maxBatchSize: 5,
          maxBatchTimeout: 2,
          maxRetries: 4,
          deadLetterQueue: "learn-mcp-step-20-events-dlq",
        }),
        triggers.queue({ name: "learn-mcp-step-20-events-dlq", maxBatchSize: 5, maxBatchTimeout: 5, maxRetries: 3 }),
      ],
    },
  };
});
