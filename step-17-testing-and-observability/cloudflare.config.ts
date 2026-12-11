import { bindings, defineConfig, exports, triggers } from "cf/config";
// Importing the entry file this way (not as a path string) lets cf type
// `exports` in the code from what src/index.ts really exports.
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

// Step 17's Worker, in a typed config file that the Cloudflare CLI (`cf`) reads.
// Copied from step 16. The ids of zeros, ones and twos are placeholders until step 17's
// own resources are created (before the first deploy).
// Step 17 gets its own resources (all in the account below) and never reuses
// an earlier step's ids, so earlier steps stay live while they are graded.
//
// D1 migrations: cf has no `migrations_dir` setting. Apply them with
//   npx cf d1 migrations apply <database id> --dir migrations --local   (first)
//   npx cf d1 migrations apply <database id> --dir migrations           (remote)
export default defineConfig({
  // Which of my Cloudflare accounts this step lives in (not a secret). Steps 1
  // to 10 are in the first one, whose free Hyperdrive configs are used up, so
  // from step 11 I use a second free account, and from step 16 a third (see NOTES.md).
  accountId: "b7286b74070e1caa909a2b24b75efd80",
  worker: {
    name: "learn-mcp-step-17",
    entrypoint,
    // The day this step was created (UTC). No nodejs_compat flag is needed:
    // Node.js compatibility (which the `pg` driver uses) is on by default for
    // dates from 2026-08-04.
    // Step 17: run next to the data (Neon in AWS Singapore, D1 in Asia-Pacific).
    // Claude calls from the US: without this the Worker ran there, each of the ~20
    // database queries of one sign-in crossed the Pacific, the token request took
    // 10 seconds and Claude gave up. Found in this step's traces.
    placement: { region: "aws:ap-southeast-1" },
    compatibilityDate: "2026-12-11",
    workersDev: true,
    // No extra per-version preview addresses: they would be more public URLs
    // pointing at the same production bindings (Hyperdrive and D1).
    previewUrls: false,
    // Step 17: keep logs and traces for every request (see OBSERVABILITY.md).
    observability: { enabled: true, logs: { enabled: true }, traces: { enabled: true, headSamplingRate: 1 } },

    env: {
      // Public address of this Worker. It becomes the OAuth "issuer" and is
      // baked into tokens. Local dev overrides it in .dev.vars. (Not a secret.)
      BETTER_AUTH_URL: bindings.text("https://learn-mcp-step-17.akn-shazil-3.workers.dev"),
      // Which embedder search uses: "workers-ai" (bge-m3, real meaning) here;
      // the tests override it with "test" (offline, free, same answer every time).
      EMBEDDINGS: bindings.text("workers-ai"),
      // Workers AI, for the bge-m3 embeddings. No API key in the Worker: the
      // binding is the permission (10,000 neurons a day are free).
      AI: bindings.ai({}),
      // Auth data ONLY (users, sessions, companies, OAuth clients). Step 17 has
      // its OWN D1 database: Better Auth encrypts its signing keys with
      // BETTER_AUTH_SECRET, so two Workers with different secrets can't share
      // one. Created with `npx cf d1 create learn-mcp-step-17-auth`.
      AUTH_DB: bindings.d1({ name: "learn-mcp-step-17-auth", id: "96c0b73d-2e94-441f-b650-d73445e3e236" }),
      // Step 11's UserState Durable Object and step 13's report Workflow are
      // classes of THIS Worker, so they need no binding: the code reaches them
      // as exports.UserState and exports.SalesReportWorkflow (from
      // "cloudflare:workers"), which are typed. See `exports` below.
      // Step 12: bulk order imports. This Worker is the producer and the
      // consumer (triggers below). Step-numbered, because a queue has one consumer.
      ORDER_IMPORTS: bindings.queue({ name: "learn-mcp-step-17-order-imports" }),
      // Step 15: "something happened" wake-ups for event delivery. The message
      // holds only the tenant envelope; the events themselves are in Neon.
      EVENTS: bindings.queue({ name: "learn-mcp-step-17-events" }),
      // Business data lives in Neon, reached through Hyperdrive (pooled, warm
      // connections). Each config holds the app_connector connection string of
      // a step-17 branch and was created with caching disabled (see NOTES.md).
      // Locally, `cf dev` connects straight to the database in
      // CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_<BINDING> (git-ignored .env).
      // The shared database (every company not on the enterprise tier):
      HYPERDRIVE: bindings.hyperdrive({ id: "8c6aa4b29a1a4edd91eb1d63c891d77a" }),
      // The enterprise company's own database, in its own Neon project:
      HYPERDRIVE_ENTERPRISE: bindings.hyperdrive({ id: "5dbd9b3c8f474ba69e978b5ddf001692" }),
      // Cache only: each company's settings (org:<orgId>:settings) and, for an
      // enterprise company, which database it uses (org:<orgId>:route).
      SETTINGS_KV: bindings.kv({ id: "c9d7b532390248f8ab29056763139dca" }),
    },

    // The classes this Worker exports for Cloudflare to run. SQLite storage is
    // the only kind on the free plan (this replaces wrangler's "migrations" tag).
    exports: {
      default: exports.worker(),
      UserState: exports.durableObject({ storage: "sqlite" }),
      // Step 15: one object per company holds its webhook subscriptions.
      CompanyEvents: exports.durableObject({ storage: "sqlite" }),
      SalesReportWorkflow: exports.workflow({ name: "learn-mcp-step-17-sales-reports" }),
    },

    triggers: [
      // Up to 5 messages (of 50 rows each) per run, or whatever arrived in 5 s.
      // A failed message is tried 3 more times, then moved to the dead-letter
      // queue. One consumer at a time: imports share the company's order counter.
      triggers.queue({
        name: "learn-mcp-step-17-order-imports",
        maxBatchSize: 5,
        maxBatchTimeout: 5,
        maxRetries: 3,
        maxConcurrency: 1,
        deadLetterQueue: "learn-mcp-step-17-order-imports-dlq",
      }),
      // The dead-letter queue has a consumer too: it marks those rows failed,
      // so an import always finishes.
      triggers.queue({ name: "learn-mcp-step-17-order-imports-dlq", maxBatchSize: 5, maxBatchTimeout: 5, maxRetries: 10 }),
      // Step 15: event delivery. Retried 4 times with a growing wait, then the
      // dead-letter queue (nothing is lost: the events stay in Neon).
      triggers.queue({
        name: "learn-mcp-step-17-events",
        maxBatchSize: 5,
        maxBatchTimeout: 2,
        maxRetries: 4,
        deadLetterQueue: "learn-mcp-step-17-events-dlq",
      }),
      triggers.queue({ name: "learn-mcp-step-17-events-dlq", maxBatchSize: 5, maxBatchTimeout: 5, maxRetries: 3 }),
    ],
  },
});
