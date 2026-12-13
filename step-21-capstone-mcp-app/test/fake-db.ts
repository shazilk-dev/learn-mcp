import { tenantDb, type Row } from "../src/db";
import type { Databases } from "../src/router";
import type { OrderRuns } from "../src/order-runs";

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
}

export const fake = {
  calls: [] as Call[],
  // Step 16: the audit rows (src/audit.ts) the Worker wrote.
  audit: [] as import("../src/audit").AuditEntry[],
  // Phase 5: what the tools asked of the order clocks (start, wake, stop).
  runs: [] as { op: "create" | "event" | "terminate"; id: string; params?: unknown; payload?: unknown }[],
  // How many connections were opened and given back (each tool call = one).
  opened: 0,
  released: 0,
  // Rows to answer with; by default every query returns no rows.
  respond: (_text: string, _params: unknown[]): Row[] => [],
  // The company_settings row of a company. None = the defaults.
  settings: (_orgId: string): Row[] => [],
  reset() {
    this.settings = () => [];
    this.calls = [];
    this.audit = [];
    this.runs = [];
    this.opened = 0;
    this.released = 0;
    this.respond = () => [];
  },
  // Only the tools' own queries, without BEGIN/set_config/COMMIT/ROLLBACK and
  // without the settings lookup.
  toolQueries() {
    return this.calls.filter((c) => !/^(BEGIN|COMMIT|ROLLBACK)$/.test(c.text) && !c.text.includes("set_config(") && !/FROM company_settings/.test(c.text));
  },
  // The statements of the LAST transaction.
  lastTransaction() {
    const last = this.calls.at(-1)?.conn;
    return this.calls.filter((c) => c.conn === last);
  },
};
fake.reset();

// One fake database (Stockroom Inventory keeps every company in the shared
// database), recording every statement.
export const fakeDb = tenantDb(async () => {
  const conn = ++fake.opened;
  return {
    conn: {
      async query(text: string, params: unknown[] = []) {
        fake.calls.push({ text, params, conn });
        if (/^(BEGIN|COMMIT|ROLLBACK)$/.test(text) || text.includes("set_config(")) return { rows: [] };
        if (/^\s*SELECT \(approval_limit_paisa[\s\S]*FROM company_settings/.test(text)) return { rows: fake.settings(params[0] as string) };
        return { rows: fake.respond(text, params) };
      },
    },
    release: async () => {
      fake.released++;
    },
  };
});

export const fakeDatabases: Databases = { shared: fakeDb };

// Phase 5: a stand-in for the purchase-order Workflow that only records what
// the tools asked for. test/workflow.test.ts runs the REAL Workflow instead.
export const fakeRuns: OrderRuns = {
  create: async ({ id, params }) => void fake.runs.push({ op: "create", id, params }),
  get: async (id) => ({
    sendEvent: async (event) => void fake.runs.push({ op: "event", id, payload: event.payload }),
    terminate: async () => void fake.runs.push({ op: "terminate", id }),
  }),
};
