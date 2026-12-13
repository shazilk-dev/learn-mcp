// Puts a company on a tier. Only the owner can do this: no tool can.
//
//   npm run tenants:set -- --org <company id> --tier enterprise --binding HYPERDRIVE_ENTERPRISE
//   npm run tenants:set -- --org <company id> --tier shared
//   (tenants:set:prod uses .env.production)
//
// It does NOT move any data. If the company already has rows in the database it
// is leaving, the script stops: copy and check them first, or add
// --leave-data if they are only demo rows you do not need.
import pg from "pg";
import { connectionString, dedicatedTargets, describeUrl, envNameFor } from "./target.ts";
import { setTenant } from "./tenants.ts";

const arg = (name: string) => {
  const at = process.argv.indexOf(`--${name}`);
  return at > 0 ? process.argv[at + 1] : undefined;
};
const orgId = arg("org");
const tier = arg("tier");
const binding = arg("binding");

if (!orgId || !/^[A-Za-z0-9_-]{8,64}$/.test(orgId) || (tier !== "shared" && tier !== "enterprise") || (tier === "enterprise" && !binding)) {
  console.error("Usage: npm run tenants:set -- --org <company id> --tier shared | --tier enterprise --binding HYPERDRIVE_ENTERPRISE");
  process.exit(1);
}

const connect = async (url: string) => {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  return client;
};
const shared = await connect(connectionString());
const targets = dedicatedTargets();
const open: pg.Client[] = [shared];
try {
  const dedicated = async (name: string) => {
    const url = targets.get(name);
    if (!url) throw new Error(`${envNameFor(name)} is not set, so I cannot reach the database behind ${name}.`);
    console.log(`Dedicated database (${name}): ${describeUrl(url)}`);
    const client = await connect(url);
    open.push(client);
    return client;
  };
  console.log(`Shared database: ${describeUrl(connectionString())}`);
  await setTenant({ shared, dedicated }, orgId, tier === "enterprise" ? { tier, binding: binding! } : { tier: "shared" }, process.argv.includes("--leave-data"));
  console.log(`Company ${orgId} is now on the ${tier} tier. A cached route can live for up to 60 seconds.`);
} finally {
  await Promise.all(open.map((c) => c.end()));
}
