import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// Runs the tests inside the real Workers runtime (workerd), using cloudflare.config.ts.
// The tests get their own throwaway local D1 database, built from the same
// migration files we deploy, and fixed test values for the auth settings.
// The Worker tests never open a real database connection (they plug in the
// recording fake from test/fake-db.ts), but the runtime still wants SOME local
// address for the Hyperdrive binding before it starts. Port 1 is never used.
process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE ??= "postgres://unused:unused@127.0.0.1:1/unused";
process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_ENTERPRISE ??= "postgres://unused:unused@127.0.0.1:1/unused";

export default defineConfig(async () => {
  const migrations = await readD1Migrations("./migrations");
  return {
    plugins: [
      cloudflareTest({
        config: true,
        // The AI binding is a REMOTE one (it calls Cloudflare). Tests must work
        // offline, cost nothing and never need a login, so remote bindings are
        // off and EMBEDDINGS=test makes the Worker use the offline embedder.
        remoteBindings: false,
        miniflare: {
          // A test-only handle on the report Workflow: introspectWorkflow()
          // needs a binding, while the Worker itself uses exports.SalesReportWorkflow.
          // Runs started through exports are introspected through it too.
          workflows: { REPORTS_INTROSPECT: { name: "learn-mcp-step-17-sales-reports", className: "SalesReportWorkflow" } },
          bindings: {
            TEST_MIGRATIONS: migrations,
            BETTER_AUTH_SECRET: "test-secret-test-secret-test-secret-123456",
            BETTER_AUTH_URL: "https://example.com",
            EMBEDDINGS: "test",
            // Signs confirmations (src/confirm.ts); any 32+ character test value.
            CONFIRM_STATE_SECRET: "test-confirm-secret-test-confirm-secret-0123456789",
          },
        },
      }),
    ],
    // The very first request has to load and compile the server code, which can
    // take more than vitest's default 5 seconds on a cold machine. Sign-up also
    // hashes a password. Later requests are fast.
    // Only the Worker tests here; test/sql/ and tests/tenancy/sql/ run in Node
    // against a real Postgres (vitest.sql.config.ts).
    test: { include: ["test/*.test.ts", "tests/tenancy/*.test.ts"], testTimeout: 30_000, setupFiles: ["./test/apply-migrations.ts"] },
  };
});
