import { tenantDb, type Row } from "../src/db";
import type { Databases } from "../src/router";

// The Worker tests run inside workerd, which cannot reach a real Postgres. So
// here the database is a FAKE that records every statement and its parameters
// and answers with rows the test chose. It goes through the REAL forTenant
// (src/db.ts), so the tests see exactly what a real connection would get:
// BEGIN, set_config(company, true), the tool's queries, then COMMIT or ROLLBACK.
// The SQL itself, and row-level security, are tested against a real Postgres
// in test/sql/.
export interface Call {
  text: string;
  params: unknown[];
  conn?: number; // which connection ran it (1, 2, ...): a transaction lives on ONE connection
  db?: string; // which database: "shared" or a dedicated binding name
}

export const fake = {
  calls: [] as Call[],
  // Queue messages the Worker sent (step 12).
  sent: [] as unknown[],
  // Report Workflow runs the Worker started, and events it sent them (step 13).
  runs: [] as { id: string; params: unknown }[],
  events: [] as { id: string; event: unknown }[],
  sendFails: false,
  // How many connections were opened and given back (each tool call = one).
  opened: 0,
  released: 0,
  // Rows to answer with; by default every query returns no rows, and the
  // "does this company have data?" check says yes.
  respond: (_text: string, _params: unknown[], _db?: string): Row[] => [],
  // The `tenants` row each database holds for a company. None = shared tier.
  tenant: (_orgId: string, _db: string): Row[] => [],
  // The company_settings row of a company. None = the defaults.
  settings: (_orgId: string): Row[] => [],
  // The company_playbook row of a company. None = an empty playbook.
  playbook: (_orgId: string): Row[] => [],
  reset() {
    this.playbook = () => [];
    this.settings = () => [];
    this.tenant = () => [];
    this.calls = [];
    this.sent = [];
    this.runs = [];
    this.events = [];
    this.sendFails = false;
    this.opened = 0;
    this.released = 0;
    this.respond = (text) => (text.includes("AS has") ? [{ has: true }] : []);
  },
  // Only the tools' own queries, without BEGIN/set_config/COMMIT/ROLLBACK and
  // without the lookups of the company's tier and settings.
  toolQueries() {
    return this.calls.filter((c) => !/^(BEGIN|COMMIT|ROLLBACK)$/.test(c.text) && !c.text.includes("set_config(") && !c.text.includes("FROM tenants") && !/FROM company_settings/.test(c.text));
  },
  // The statements of the LAST transaction (the tool's; the router's came first).
  lastTransaction() {
    const last = this.calls.at(-1)?.conn;
    return this.calls.filter((c) => c.conn === last);
  },
};
fake.reset();

// Two fake databases, so the tests can see WHERE a company's queries went: the
// shared one and the enterprise company's dedicated one.
const recording = (name: string) =>
  tenantDb(async () => {
    const conn = ++fake.opened;
    return {
      conn: {
        async query(text: string, params: unknown[] = []) {
          fake.calls.push({ text, params, conn, db: name });
          if (/^(BEGIN|COMMIT|ROLLBACK)$/.test(text) || text.includes("set_config(")) return { rows: [] };
          // The router's own lookup is answered separately, so a test that makes
          // a TOOL's queries fail doesn't also break routing (and vice versa).
          if (text.includes("FROM tenants")) return { rows: fake.tenant(params[0] as string, name) };
          if (/^\s*SELECT currency[\s\S]*FROM company_settings/.test(text)) return { rows: fake.settings(params[0] as string) };
          if (/^\s*SELECT monthly_revenue_target[\s\S]*FROM company_playbook/.test(text)) return { rows: fake.playbook(params[0] as string) };
          return { rows: fake.respond(text, params, name) };
        },
      },
      release: async () => {
        fake.released++;
      },
    };
  });

export const fakeDb = recording("shared");
export const fakeDatabases: Databases = { shared: fakeDb, dedicated: { HYPERDRIVE_ENTERPRISE: recording("HYPERDRIVE_ENTERPRISE") } };
