import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";
import { asWorkerRole, databaseUrl } from "./test/e2e/databases.ts";

// Phase 7: END-TO-END tests (step 17's idea, step 20's files). The real Worker,
// in the Workers runtime, with a real Postgres behind Hyperdrive's local
// connection and the Worker's own database role: sign-in, tools, row-level
// security, the Workflow, logs and audit together. Nothing is faked.
// Needs the local Postgres container (see .dev.vars.example):  npm run test:e2e
const owner = databaseUrl();
process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE = asWorkerRole(owner);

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
            CONFIRM_STATE_SECRET: "test-confirm-secret-test-confirm-secret-0123456789",
            // The owner's string, only so the test can load each company's demo data.
            E2E_OWNER: owner,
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
