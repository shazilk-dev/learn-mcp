import { hyperdriveDb } from "./db";
import type { Databases } from "./router";

// How the Worker reaches the sales databases. In production: node-postgres
// through the Hyperdrive bindings, logged in as app_connector. The fetch
// handler, the queue consumer (step 12) and the report Workflow (step 13) all
// use this one function, so they can never disagree about where a company's
// data is. Add a line here for each dedicated database.
export type MakeDatabases = (env: Env) => Databases;
export const viaHyperdrive: MakeDatabases = (env) => ({
  shared: hyperdriveDb(env.HYPERDRIVE),
  dedicated: { HYPERDRIVE_ENTERPRISE: hyperdriveDb(env.HYPERDRIVE_ENTERPRISE) },
});
