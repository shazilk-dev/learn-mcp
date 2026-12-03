import { defineConfig } from "vitest/config";

// The SQL tests run in plain Node against a REAL Postgres (your Neon try
// branch, from DATABASE_URL in .dev.vars), because only a real database can
// prove the SQL, the keys and the constraints are right.
// Run `npm run db:migrate` first. Every test runs inside a transaction that is
// rolled back, so the tests never leave anything behind.
export default defineConfig({
  test: {
    include: ["test/sql/**/*.test.ts"],
    environment: "node",
    testTimeout: 30_000,
    // One connection, one test at a time: each test owns the transaction.
    fileParallelism: false,
  },
});
