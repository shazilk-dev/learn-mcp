import { defineConfig } from "vitest/config";

// The SQL tests run in plain Node against a REAL Postgres (your test database:
// a throwaway Postgres with pgvector, OWNER string from DATABASE_URL in
// .dev.vars, or CI's container), because
// only a real database can prove the SQL, the keys, the constraints and the
// row-level security are right. test/sql/isolation.test.ts switches to the
// Worker's role (app_connector) inside each test.
// tests/tenancy/sql/ also needs DATABASE_URL_ENTERPRISE (the second test
// database). Run `npm run db:migrate:all` first. Almost every test runs inside a transaction
// that is rolled back; the two that need real COMMITs clean up after themselves.
export default defineConfig({
  test: {
    include: ["test/sql/**/*.test.ts", "tests/tenancy/sql/**/*.test.ts"],
    environment: "node",
    // 30 s is plenty for a database on the same machine or in CI's container. Against a
    // database on another continent (step 18: the staging Neon branch is in Singapore and
    // GitHub's runner is in the US) a test that makes dozens of calls needs more, so the
    // staging job sets SQL_TEST_TIMEOUT_MS. A longer wait never hides a failure: an
    // assertion that is wrong still fails at once; only a slow answer is waited for.
    testTimeout: Number(process.env.SQL_TEST_TIMEOUT_MS ?? 30_000),
    // beforeEach copies the demo company over the internet; 10 s (the default)
    // is too short on a slow link, and a half-run hook breaks the tests after it.
    hookTimeout: 60_000,
    // One connection, one test at a time: each test owns the transaction.
    fileParallelism: false,
  },
});
