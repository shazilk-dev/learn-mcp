// Loads the two demo companies into ONE database, as the OWNER role.
//
//   npm run db:seed                       -> test database (.dev.vars), demo ids
//   npm run db:seed -- --noor=<orgId> --karachi=<orgId>
//                                         -> the companies' real ids from sign-in
//   npm run db:seed:prod -- --noor=<orgId>   (Phase 7, only with my approval)
//
// Give one company or both. Each is loaded in ONE transaction: it fully
// appears or not at all, and a company that already has products is refused.
import pg from "pg";
import { seedCompany } from "../db/seed.ts";
import { KARACHI_KIRYANA, NOOR_TRADERS, type CompanySeed } from "../db/seed-data.ts";
import { connectionString, describeTarget } from "./target.ts";

const arg = (name: string) => process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
let targets: Array<[string, CompanySeed]> = [];
if (arg("noor")) targets.push([arg("noor")!, NOOR_TRADERS]);
if (arg("karachi")) targets.push([arg("karachi")!, KARACHI_KIRYANA]);
if (!targets.length) targets = [["demo-noor-traders", NOOR_TRADERS], ["demo-karachi-kiryana", KARACHI_KIRYANA]];

console.log(`Seeding ${describeTarget()}`);
const client = new pg.Client({ connectionString: connectionString() });
await client.connect();
try {
  for (const [orgId, company] of targets) {
    await client.query("BEGIN");
    try {
      const done = await seedCompany(async (text, params) => (await client.query(text, params)).rows, orgId, company);
      await client.query("COMMIT");
      console.log(`  ${company.label} as ${orgId}: ${done.products} products, ${done.suppliers} suppliers, ${done.movements} stock movements, ${done.orders} orders`);
    } catch (error) {
      await client.query("ROLLBACK");
      throw new Error(`${company.label} was not loaded (rolled back): ${(error as Error).message}`);
    }
  }
  // Fresh statistics for the planner. Right after a bulk load Postgres still
  // thinks the tables are nearly empty, and picks a plan for the stock view that
  // re-reads every movement once per product: 6 seconds instead of 10 ms on
  // the demo data (found by the end-to-end tests in Phase 7), past the Worker's
  // 3-second query limit. Autovacuum would fix it later; this fixes it now.
  await client.query("ANALYZE");
  console.log("  statistics refreshed (ANALYZE)");
} finally {
  await client.end();
}
