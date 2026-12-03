import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// Runs the tests inside the real Workers runtime (workerd), using wrangler.jsonc.
// The tests get their own throwaway local D1 database, built from the same
// migration files we deploy, and fixed test values for the auth settings.
export default defineConfig(async () => {
  const migrations = await readD1Migrations("./migrations");
  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: "./wrangler.jsonc" },
        miniflare: {
          bindings: {
            TEST_MIGRATIONS: migrations,
            BETTER_AUTH_SECRET: "test-secret-test-secret-test-secret-123456",
            BETTER_AUTH_URL: "https://example.com",
          },
        },
      }),
    ],
    // The very first request has to load and compile the server code, which can
    // take more than vitest's default 5 seconds on a cold machine. Sign-up also
    // hashes a password. Later requests are fast.
    // Only the Worker tests here; test/sql/ runs in Node against a real Postgres
    // (vitest.sql.config.ts).
    test: { include: ["test/*.test.ts"], testTimeout: 30_000, setupFiles: ["./test/apply-migrations.ts"] },
  };
});
