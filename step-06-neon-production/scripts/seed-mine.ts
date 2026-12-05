// Copies the demo company's sales data into YOUR company, so your signed-in
// account sees it in Claude and ChatGPT.
//
//   npm run db:seed:mine -- --org <your company id>         (step-06-dev branch)
//   npm run db:seed:mine:prod -- --org <your company id>    (real step-06 branch)
//
// Your company id comes from the sign-in database (D1), for example:
//   npx wrangler d1 execute learn-mcp-auth-06 --remote --command "SELECT id, name FROM organization"
//
// Safe to run twice: rows that already exist are skipped (ON CONFLICT DO NOTHING).
// Everything runs in one transaction, so it copies all of it or none of it.
import pg from "pg";
import { connectionString, describeTarget } from "./target.ts";
import { copyDemoData } from "../db/seed.ts";

const at = process.argv.indexOf("--org");
const orgId = at > 0 ? process.argv[at + 1] : undefined;
// Better Auth ids are letters and digits; refuse anything else before we touch SQL.
if (!orgId || !/^[A-Za-z0-9_-]{8,64}$/.test(orgId) || orgId === "demo") {
  console.error("Usage: npm run db:seed:mine -- --org <your company id>   (letters and digits, not 'demo')");
  process.exit(1);
}

const client = new pg.Client({ connectionString: connectionString() });
await client.connect();
console.log(`Copying demo data into company ${orgId} on ${describeTarget()}`);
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
