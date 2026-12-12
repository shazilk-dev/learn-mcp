import { bindings, defineConfig, exports, triggers } from "cf/config";
// Importing the entry file this way (not as a path string) lets cf type
// `exports` in the code from what src/index.ts really exports.
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

// Step 18: ONE config file, TWO environments, chosen with `--mode`:
//
//   cf deploy --mode staging       a Worker of its own, in its own Cloudflare account
//   cf deploy --mode production    the real server (the default when no mode is given)
//
// Everything that differs between the two lives in the ENVIRONMENTS table below
// and nowhere else (scripts/check-architecture.sh fails if a resource id appears
// in any other file). Nothing is shared: staging has its own account, D1 database,
// KV namespace, queues, Workflow, Hyperdrive configs, Neon branches and secrets, so
// a staging test can never touch a real company's data (book lesson 17.8).
//
// A mode only becomes a separate Worker when it returns a different `name`, and
// cf does not merge modes the way Wrangler merged environments, so the function
// below builds a COMPLETE config for whichever mode it is given.
//
// The ids of zeros and ones are placeholders until step 18's own resources are
// created (before the first deploy). Step 18 never reuses an earlier step's ids.
//
// D1 migrations: cf has no `migrations_dir` setting. Apply them with
//   CLOUDFLARE_ACCOUNT_ID=<that environment's account> npx cf d1 migrations apply <database id> --dir migrations --local   (first)
//   CLOUDFLARE_ACCOUNT_ID=<that environment's account> npx cf d1 migrations apply <database id> --dir migrations           (remote)

interface Environment {
  // Which Cloudflare account this environment lives in (an id, not a secret).
  accountId: string;
  // "-staging" on staging, so every name below is plainly one or the other.
  suffix: string;
  // The account's workers.dev subdomain. A custom domain would replace it (see the
  // note under `workersDev`): the sign-in tokens name the server's URL, so changing it
  // means everyone connects again.
  subdomain: string;
  d1Id: string;
  kvId: string;
  // The shared database (every company not on the enterprise tier) and the
  // enterprise company's own database. Each Hyperdrive config holds the
  // app_connector string of THIS environment's Neon branch.
  hyperdriveId: string;
  hyperdriveEnterpriseId: string;
}

const ENVIRONMENTS = {
  production: {
    accountId: "b7286b74070e1caa909a2b24b75efd80", // account 3 (steps 16 to 18)
    suffix: "",
    subdomain: "akn-shazil-3",
    d1Id: "cf15bef7-a9cf-4b39-9bb0-6bc8055db315",
    kvId: "4ec3fbda71ef4411b811c2d554286488",
    hyperdriveId: "847eb666b9144269a25e90f131cf199f",
    hyperdriveEnterpriseId: "300f56d6919e4045a4263014c2208ebb",
  },
  staging: {
    // Account 4: a separate account on purpose. A mistake or a leaked key there
    // cannot reach production, and it keeps account 3 under the free plan's 10
    // Hyperdrive configs (steps 16 to 18 use 6 there).
    accountId: "97d8e19e8ffe556f64b1b7b565484a93",
    suffix: "-staging",
    subdomain: "akn-shazil-4",
    d1Id: "c191a4a4-88b4-4c49-af65-d98e767aac64",
    kvId: "60a5cf3a9bd545dca847f8bd03dc5d14",
    hyperdriveId: "47d8b832113d4440bb7e23bfab19de20",
    hyperdriveEnterpriseId: "373b1684ac294cc7a2539022078189ba",
  },
} satisfies Record<string, Environment>;

// Anything that is not "staging" (no mode at all, "development" from `cf dev`,
// "production") gets the production shape. `cf dev` and the tests use local
// copies of every resource, so this never touches production data.
export default defineConfig(({ mode }) => {
  const name = mode === "staging" ? "staging" : "production";
  const e: Environment = ENVIRONMENTS[name];
  const worker = `learn-mcp-step-18${e.suffix}`;

  return {
    accountId: e.accountId,
    worker: {
      name: worker,
      entrypoint,
      // The latest date the installed workerd (the local test runtime) accepts: today (12-12)
      // is newer than it knows, and it refuses a date in its future. No nodejs_compat flag is needed:
      // Node.js compatibility (which the `pg` driver uses) is on by default for
      // dates from 2026-08-04.
      // Run next to the data (Neon in AWS Singapore, D1 in Asia-Pacific). Claude calls
      // from the US: without this the Worker ran there and each of the ~20 database
      // queries of one sign-in crossed the Pacific (found in step 17's traces).
      placement: { region: "aws:ap-southeast-1" },
      compatibilityDate: "2026-12-11",
      // The public address is <worker>.<subdomain>.workers.dev. A custom domain is
      // NOT used in this bootcamp run (it needs a domain I own on Cloudflare). To
      // add one, give the production Worker a custom domain in the dashboard or a
      // `domains` entry here, set BETTER_AUTH_URL to it, and reconnect every client,
      // because a token's audience is the server's URL (practice question 8).
      workersDev: true,
      // No extra per-version preview addresses: they would be more public URLs
      // pointing at the same bindings (Hyperdrive and D1).
      previewUrls: false,
      // Keep logs and traces for every request (see OBSERVABILITY.md).
      observability: { enabled: true, logs: { enabled: true }, traces: { enabled: true, headSamplingRate: 1 } },

      env: {
        // Public address of this Worker. It becomes the OAuth "issuer" and is
        // baked into tokens. Local dev overrides it in .dev.vars. (Not a secret.)
        BETTER_AUTH_URL: bindings.text(`https://${worker}.${e.subdomain}.workers.dev`),
        // Which environment this is, written into /health and the logs.
        ENVIRONMENT: bindings.text(name),
        // The id of the Worker version that is answering (Cloudflare fills it in), so a
        // release check and a rollback can prove which version is live.
        VERSION: bindings.versionMetadata(),
        // Which embedder search uses: "workers-ai" (bge-m3, real meaning) here;
        // the tests override it with "test" (offline, free, same answer every time).
        EMBEDDINGS: bindings.text("workers-ai"),
        // Workers AI, for the bge-m3 embeddings. No API key in the Worker: the
        // binding is the permission (10,000 neurons a day are free).
        AI: bindings.ai({}),
        // Auth data ONLY (users, sessions, companies, OAuth clients). Each
        // environment has its OWN D1 database: Better Auth encrypts its signing keys
        // with BETTER_AUTH_SECRET, so two Workers with different secrets can't share one.
        AUTH_DB: bindings.d1({ name: `learn-mcp-step-18${e.suffix}-auth`, id: e.d1Id }),
        // Step 11's UserState Durable Object and step 13's report Workflow are
        // classes of THIS Worker, so they need no binding: the code reaches them
        // as exports.UserState and exports.SalesReportWorkflow (from
        // "cloudflare:workers"), which are typed. See `exports` below.
        // Step 12: bulk order imports. This Worker is the producer and the consumer.
        ORDER_IMPORTS: bindings.queue({ name: `learn-mcp-step-18${e.suffix}-order-imports` }),
        // Step 15: "something happened" wake-ups for event delivery. The message
        // holds only the tenant envelope; the events themselves are in Neon.
        EVENTS: bindings.queue({ name: `learn-mcp-step-18${e.suffix}-events` }),
        // Business data lives in Neon, reached through Hyperdrive (pooled, warm
        // connections), created with caching disabled (see NOTES.md).
        // Locally, `cf dev` connects straight to the database in
        // CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_<BINDING> (git-ignored .env).
        HYPERDRIVE: bindings.hyperdrive({ id: e.hyperdriveId }),
        HYPERDRIVE_ENTERPRISE: bindings.hyperdrive({ id: e.hyperdriveEnterpriseId }),
        // Cache only: each company's settings (org:<orgId>:settings) and, for an
        // enterprise company, which database it uses (org:<orgId>:route).
        SETTINGS_KV: bindings.kv({ id: e.kvId }),
      },

      // The classes this Worker exports for Cloudflare to run. SQLite storage is
      // the only kind on the free plan (this replaces wrangler's "migrations" tag).
      // NOTE for releases: a rollback is refused if a Durable Object class was added,
      // renamed or removed between the two versions (RELEASE.md).
      exports: {
        default: exports.worker(),
        UserState: exports.durableObject({ storage: "sqlite" }),
        // Step 15: one object per company holds its webhook subscriptions.
        CompanyEvents: exports.durableObject({ storage: "sqlite" }),
        SalesReportWorkflow: exports.workflow({ name: `learn-mcp-step-18${e.suffix}-sales-reports` }),
      },

      triggers: [
        // Up to 5 messages (of 50 rows each) per run, or whatever arrived in 5 s.
        // A failed message is tried 3 more times, then moved to the dead-letter
        // queue. One consumer at a time: imports share the company's order counter.
        triggers.queue({
          name: `learn-mcp-step-18${e.suffix}-order-imports`,
          maxBatchSize: 5,
          maxBatchTimeout: 5,
          maxRetries: 3,
          maxConcurrency: 1,
          deadLetterQueue: `learn-mcp-step-18${e.suffix}-order-imports-dlq`,
        }),
        // The dead-letter queue has a consumer too: it marks those rows failed,
        // so an import always finishes.
        triggers.queue({ name: `learn-mcp-step-18${e.suffix}-order-imports-dlq`, maxBatchSize: 5, maxBatchTimeout: 5, maxRetries: 10 }),
        // Step 15: event delivery. Retried 4 times with a growing wait, then the
        // dead-letter queue (nothing is lost: the events stay in Neon).
        triggers.queue({
          name: `learn-mcp-step-18${e.suffix}-events`,
          maxBatchSize: 5,
          maxBatchTimeout: 2,
          maxRetries: 4,
          deadLetterQueue: `learn-mcp-step-18${e.suffix}-events-dlq`,
        }),
        triggers.queue({ name: `learn-mcp-step-18${e.suffix}-events-dlq`, maxBatchSize: 5, maxBatchTimeout: 5, maxRetries: 3 }),
      ],
    },
  };
});
