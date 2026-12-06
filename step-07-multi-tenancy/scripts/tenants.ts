// The logic behind `npm run tenants:set`, kept apart so it can be tested.
import type pg from "pg";

type Client = Pick<pg.Client, "query">;
export interface TenantDatabases {
  shared: Client;
  dedicated: (binding: string) => Promise<Client>;
}
export type TierChange = { tier: "shared" } | { tier: "enterprise"; binding: string };

const UPSERT = `
INSERT INTO tenants (org_id, tier, db_binding) VALUES ($1, 'enterprise', $2)
ON CONFLICT (org_id) DO UPDATE SET tier = 'enterprise', db_binding = $2`;

// Business rows a company would leave behind if it changed databases.
async function orders(client: Client, orgId: string): Promise<number> {
  return Number((await client.query("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [orgId])).rows[0]?.n ?? 0);
}

export async function setTenant(databases: TenantDatabases, orgId: string, change: TierChange, leaveData = false): Promise<void> {
  const { shared } = databases;
  const current = (await shared.query("SELECT db_binding FROM tenants WHERE org_id = $1", [orgId])).rows[0]?.db_binding as string | undefined;
  const target = change.tier === "enterprise" ? change.binding : undefined;
  if (current === target) {
    // Nothing moves; still make sure the dedicated database confirms it.
    if (target) await (await databases.dedicated(target)).query(UPSERT, [orgId, target]);
    return;
  }
  const leaving = current ? await databases.dedicated(current) : shared;
  const left = await orders(leaving, orgId);
  if (left > 0 && !leaveData) {
    throw new Error(`This company has ${left} order(s) in the database it would leave. Copy them first, or pass --leave-data.`);
  }
  if (target) {
    // The dedicated database first, then the shared one: the shared database
    // never points at a database that does not confirm the company.
    await (await databases.dedicated(target)).query(UPSERT, [orgId, target]);
    await shared.query(UPSERT, [orgId, target]);
  } else {
    await shared.query("DELETE FROM tenants WHERE org_id = $1", [orgId]);
  }
  if (current) await leaving.query("DELETE FROM tenants WHERE org_id = $1", [orgId]);
}
