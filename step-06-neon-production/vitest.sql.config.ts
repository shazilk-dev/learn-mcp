import { defineConfig } from "vitest/config";

// The SQL tests run in plain Node against a REAL Postgres (your Neon
// step-06-dev branch, OWNER string from DATABASE_URL in .dev.vars), because
// only a real database can prove the SQL, the keys, the constraints and the
// row-level security are right. test/sql/isolation.test.ts switches to the
// Worker's role (app_connector) inside each test.
// Run `npm run db:migrate` first. Almost every test runs inside a transaction
// that is rolled back; the two that need real COMMITs clean up after themselves.
export default defineConfig({
  test: {
    include: ["test/sql/**/*.test.ts"],
    environment: "node",
    testTimeout: 30_000,
    // One connection, one test at a time: each test owns the transaction.
    fileParallelism: false,
  },
});
