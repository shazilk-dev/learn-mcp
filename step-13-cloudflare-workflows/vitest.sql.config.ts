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
  // The server imports its skills' .md files as text (Wrangler does the same).
  plugins: [{ name: "md-as-text", transform: (code: string, id: string) => (id.endsWith(".md") ? `export default ${JSON.stringify(code)};` : undefined) }],
  test: {
    include: ["test/sql/**/*.test.ts", "tests/tenancy/sql/**/*.test.ts"],
    environment: "node",
    testTimeout: 30_000,
    // beforeEach copies the demo company over the internet; 10 s (the default)
    // is too short on a slow link, and a half-run hook breaks the tests after it.
    hookTimeout: 60_000,
    // One connection, one test at a time: each test owns the transaction.
    fileParallelism: false,
  },
});
