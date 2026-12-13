import type { Db } from "./db";
import type { Tier } from "./tenant";

// ---------------------------------------------------------------------------
// THE TENANT ROUTER: the one place that turns a company into a database.
//
// Stockroom Inventory keeps every company in the SHARED database, with
// row-level security (PLAN.md 2.2: Noor Traders needs no database of its own).
// So the route is always the shared database, wrapped so that it only ever
// works for the ONE company this request was verified for.
//
// If an enterprise customer ever needs its own database, this file is where it
// goes back in (step 7's router): the tools would not change, because they only
// ever see a `Db`.
// ---------------------------------------------------------------------------

export interface Databases {
  shared: Db;
}

export interface Route {
  tier: Tier;
  db: Db;
}

// Raised when a request's database is asked to work for another company.
export class RoutingError extends Error {}

// A Db that only ever works for ONE company. Even a bug that passed another
// company's id further down would be stopped here.
function onlyFor(orgId: string, db: Db): Db {
  return {
    async forTenant(asked, work) {
      if (asked !== orgId) throw new RoutingError("This request's database belongs to another company");
      return db.forTenant(asked, work);
    },
  };
}

export function routeFor(orgId: string, databases: Databases): Route {
  return { tier: "shared", db: onlyFor(orgId, databases.shared) };
}
