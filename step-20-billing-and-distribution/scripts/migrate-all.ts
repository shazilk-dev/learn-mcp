// Applies the same numbered migrations to EVERY tenant database: the shared one
// (DATABASE_URL) and each dedicated one (DATABASE_URL_<NAME>, one for each
// HYPERDRIVE_<NAME> binding).
//
//   npm run db:migrate:all        -> the dev branches (.dev.vars)
//   npm run db:migrate:all:prod   -> the real branches (.env.production)
//
// It fails loudly if a company is routed to a database it has no connection
// string for, so a dedicated database can't be silently left behind.
import pg from "pg";
import { migrate } from "./migrations.ts";
import { connectionString, dedicatedTargets, describeUrl, envNameFor } from "./target.ts";

const shared = connectionString();
console.log(`Migrating the shared database: ${describeUrl(shared)}`);
await migrate(shared);

const targets = dedicatedTargets();
const client = new pg.Client({ connectionString: shared });
await client.connect();
const routed = (await client.query<{ db_binding: string }>("SELECT db_binding FROM tenants WHERE db_binding IS NOT NULL")).rows;
await client.end();

const failures: string[] = [];
for (const { db_binding } of routed) {
  if (!targets.has(db_binding)) failures.push(`${db_binding}: a company is routed here, but ${envNameFor(db_binding)} is not set`);
}
for (const [binding, url] of targets) {
  console.log(`\nMigrating ${binding}: ${describeUrl(url)}`);
  if (url === shared) {
    failures.push(`${binding}: its connection string is the shared database's`);
    continue;
  }
  try {
    await migrate(url);
  } catch (error) {
    failures.push(`${binding}: ${(error as Error).message}`);
  }
}
if (targets.size === 0) console.log("\nNo dedicated databases configured (no DATABASE_URL_<NAME> set).");
if (failures.length) {
  console.error(`\nNOT all databases are migrated:\n  ${failures.join("\n  ")}`);
  process.exit(1);
}
console.log("\nAll tenant databases are migrated.");
