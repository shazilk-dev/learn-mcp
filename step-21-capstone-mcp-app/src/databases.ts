import { hyperdriveDb } from "./db";
import type { Databases } from "./router";

// How the Worker reaches the inventory database. In production: node-postgres
// through the Hyperdrive binding, logged in as app_connector. The fetch handler
// and the purchase-order Workflow (Phase 5) both use this one function, so they
// can never disagree about where a company's data is.
export type MakeDatabases = (env: Env) => Databases;
export const viaHyperdrive: MakeDatabases = (env) => ({
  shared: hyperdriveDb(env.HYPERDRIVE),
});
