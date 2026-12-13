import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";
import { asWorkerRole, databaseUrls } from "./test/e2e/databases.ts";

// Step 17: END-TO-END tests. The real Worker, in the Workers runtime, with a
// real Postgres behind Hyperdrive's local connection and the Worker's own
// database role: sign-in, tools, row-level security, logs and audit together.
// Needs two local databases (see test/e2e/databases.ts):  npm run test:e2e
const { shared, enterprise } = databaseUrls();
process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE = asWorkerRole(shared);
process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_ENTERPRISE = asWorkerRole(enterprise);

export default defineConfig(async () => {
  const migrations = await readD1Migrations("./migrations");
  return {
    plugins: [
      cloudflareTest({
        config: true,
        remoteBindings: false,
        miniflare: {
          bindings: {
            TEST_MIGRATIONS: migrations,
            BETTER_AUTH_SECRET: "test-secret-test-secret-test-secret-123456",
            BETTER_AUTH_URL: "https://example.com",
            EMBEDDINGS: "test",
            CONFIRM_STATE_SECRET: "test-confirm-secret-test-confirm-secret-0123456789",
            // The owner's strings, only so the test can set up each company's data.
            E2E_OWNER_SHARED: shared,
            E2E_OWNER_ENTERPRISE: enterprise,
          },
        },
      }),
    ],
    test: {
      include: ["test/e2e/*.e2e.test.ts"],
      globalSetup: ["./test/e2e/setup.ts"],
      setupFiles: ["./test/apply-migrations.ts"],
      testTimeout: 60_000,
      hookTimeout: 90_000,
    },
  };
});
