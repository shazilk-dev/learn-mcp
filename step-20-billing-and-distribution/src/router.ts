import type { Db, SharedDb } from "./db";
import { tenantKey, type Tier } from "./tenant";

// ---------------------------------------------------------------------------
// THE TENANT ROUTER: the one place that turns a company into a database.
//
//   no row in `tenants`            -> the shared database
//   enterprise row, known binding  -> that company's own database
//   anything else                  -> refused
//
// It never "falls back" to the shared database: that would quietly put an
// enterprise company's data in the wrong place. Tools never see any of this;
// they get a `Db` and call forTenant as before.
// ---------------------------------------------------------------------------

export interface Databases {
  shared: SharedDb;
  // binding name (as stored in tenants.db_binding) -> that company's database
  dedicated: Record<string, Db>;
}

export interface Route {
  tier: Tier;
  db: Db;
}

// Raised when we cannot say for sure which database is this company's.
export class RoutingError extends Error {}

export const TENANT_SQL = `SELECT tier, db_binding FROM tenants WHERE org_id = $1`;

// KV's smallest expiry. Only "dedicated" answers are cached (see resolveRoute).
export const ROUTE_CACHE_SECONDS = 60;

// A Db that only ever works for ONE company. Even a bug that passed another
// company's id further down would be stopped here.
function onlyFor(orgId: string, db: Db, prove?: Parameters<Db["forTenant"]>[1]): Db {
  return {
    async forTenant(asked, work) {
      if (asked !== orgId) throw new RoutingError("This request's database belongs to another company");
      return db.forTenant(asked, async (query) => {
        if (prove) await prove(query);
        return work(query);
      });
    },
  };
}

function dedicatedRoute(orgId: string, binding: string, databases: Databases): Route {
  // Object.hasOwn: a binding name like "constructor" must not find anything.
  const db = Object.hasOwn(databases.dedicated, binding) ? databases.dedicated[binding] : undefined;
  if (!db) throw new RoutingError("This company's database is not configured on this server");
  return {
    tier: "enterprise",
    // Second lock: the dedicated database must itself say it belongs to this
    // company. A wrongly wired binding (or a stale cache) is refused before
    // any tool query runs, inside the same transaction.
    db: onlyFor(orgId, db, async (query) => {
      const [row] = await query(TENANT_SQL, [orgId]);
      if (row?.tier !== "enterprise" || row.db_binding !== binding) {
        throw new RoutingError("The database behind this company's binding does not belong to it");
      }
    }),
  };
}

export async function resolveRoute(orgId: string, databases: Databases, cache: KVNamespace): Promise<Route> {
  const key = tenantKey({ orgId }, "route");
  const cached = await cache.get(key);
  if (cached) return dedicatedRoute(orgId, cached, databases);

  // The lookup itself runs as this company, under row-level security: it can
  // only ever see this company's own row. Any error propagates (refused).
  const [row] = await databases.shared.forTenant(orgId, (query) => query(TENANT_SQL, [orgId]));
  if (!row || row.tier === "shared") {
    // Deliberately NOT cached: a company that has just moved to enterprise must
    // not keep writing to the shared database because of an old cached answer.
    return { tier: "shared", db: onlyFor(orgId, databases.shared) };
  }
  if (row.tier !== "enterprise" || typeof row.db_binding !== "string") {
    throw new RoutingError("This company's tenant record is not valid");
  }
  const route = dedicatedRoute(orgId, row.db_binding, databases);
  await cache.put(key, row.db_binding, { expirationTtl: ROUTE_CACHE_SECONDS });
  return route;
}
