// Copies the demo company's sales data into YOUR company, so your signed-in
// account sees it in Claude and ChatGPT.
//
//   npm run db:seed:mine -- --org <your company id>         (your test database)
//   npm run db:seed:mine:prod -- --org <your company id>    (real step-18 branch)
//
// For an ENTERPRISE company, add --target HYPERDRIVE_ENTERPRISE, so the data
// goes into its own database (set its tier with tenants:set first).
//
// Your company id comes from the sign-in database (D1), for example:
//   npx cf d1 query <auth database id> --sql "SELECT id, name FROM organization"
// (cf takes the database ID from cloudflare.config.ts, not its name, and it
// reads the REMOTE database; Claude runs it and you approve it.)
//
// Safe to run twice: rows that already exist are skipped (ON CONFLICT DO NOTHING).
// Everything runs in one transaction, so it copies all of it or none of it.
import pg from "pg";
import { connectionString, describeUrl, envNameFor } from "./target.ts";
import { copyDemoData } from "../db/seed.ts";

const at = process.argv.indexOf("--org");
const orgId = at > 0 ? process.argv[at + 1] : undefined;
// Better Auth ids are letters and digits; refuse anything else before we touch SQL.
if (!orgId || !/^[A-Za-z0-9_-]{8,64}$/.test(orgId) || orgId === "demo") {
  console.error("Usage: npm run db:seed:mine -- --org <your company id>   (letters and digits, not 'demo')");
  process.exit(1);
}

const to = process.argv.indexOf("--target");
const url = connectionString(to > 0 ? envNameFor(process.argv[to + 1] ?? "") : "DATABASE_URL");

const client = new pg.Client({ connectionString: url });
await client.connect();
console.log(`Copying demo data into company ${orgId} on ${describeUrl(url)}`);
try {
  await client.query("BEGIN");
  const counts = await copyDemoData(async (text, params) => (await client.query(text, params)).rowCount ?? 0, orgId);
  await client.query("COMMIT");
  for (const [table, n] of Object.entries(counts)) console.log(`  ${table}: ${n} new row(s)`);
} catch (error) {
  await client.query("ROLLBACK");
  throw error;
} finally {
  await client.end();
}
