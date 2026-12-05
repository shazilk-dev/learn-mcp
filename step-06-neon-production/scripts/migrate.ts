// Applies the numbered SQL files in db/migrations/ to the database in
// DATABASE_URL, once each and in order, and records which ones ran.
//
//   npm run db:migrate        -> your step-06-dev branch (DATABASE_URL in .dev.vars)
//   npm run db:migrate:prod   -> your real step-06 branch (.env.production)
//
// Rules this script enforces (book lesson 19.6):
//   * Files run in name order: 0001_..., 0002_..., and each one only once.
//   * Each file runs inside a transaction: it either fully applies or not at all.
//   * A file that already ran must never be edited. We store a fingerprint
//     (sha256) of each file and stop if it changed. To change the schema,
//     write a NEW migration instead.
import { createHash } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { connectionString, describeTarget } from "./target.ts";

const DIR = fileURLToPath(new URL("../db/migrations/", import.meta.url).href);

const client = new pg.Client({ connectionString: connectionString() });
await client.connect();
console.log(`Migrating ${describeTarget()}`);

try {
  // Only one migration run at a time, even if you start two by accident.
  await client.query("SELECT pg_advisory_lock(20261202)");
  await client.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      name       text PRIMARY KEY,
      sha256     text NOT NULL,
      applied_at timestamptz NOT NULL DEFAULT now()
    )`);
  const done = new Map(
    (await client.query<{ name: string; sha256: string }>("SELECT name, sha256 FROM schema_migrations")).rows.map((r) => [r.name, r.sha256]),
  );

  const files = (await readdir(DIR)).filter((f) => /^\d{4}_.+\.sql$/.test(f)).sort();
  let applied = 0;
  for (const file of files) {
    const sql = await readFile(join(DIR, file), "utf8");
    const sha = createHash("sha256").update(sql).digest("hex");
    const before = done.get(file);
    if (before) {
      if (before !== sha) throw new Error(`${file} was changed after it ran. Undo the edit and add a new migration instead.`);
      console.log(`  skip  ${file} (already applied)`);
      continue;
    }
    await client.query("BEGIN");
    try {
      await client.query(sql);
      await client.query("INSERT INTO schema_migrations (name, sha256) VALUES ($1, $2)", [file, sha]);
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw new Error(`${file} failed and was rolled back: ${(error as Error).message}`);
    }
    console.log(`  apply ${file}`);
    applied++;
  }
  console.log(applied ? `Done: ${applied} migration(s) applied.` : "Done: already up to date.");
} finally {
  await client.end();
}
