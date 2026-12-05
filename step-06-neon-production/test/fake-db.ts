import { tenantDb, type Row } from "../src/db";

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
  // How many connections were opened and given back (each tool call = one).
  opened: 0,
  released: 0,
  // Rows to answer with; by default every query returns no rows, and the
  // "does this company have data?" check says yes.
  respond: (_text: string, _params: unknown[]): Row[] => [],
  reset() {
    this.calls = [];
    this.opened = 0;
    this.released = 0;
    this.respond = (text) => (text.includes("AS has") ? [{ has: true }] : []);
  },
  // Only the tools' own queries, without BEGIN/set_config/COMMIT/ROLLBACK.
  toolQueries() {
    return this.calls.filter((c) => !/^(BEGIN|COMMIT|ROLLBACK)$/.test(c.text) && !c.text.includes("set_config("));
  },
};
fake.reset();

export const fakeDb = tenantDb(async () => {
  const conn = ++fake.opened;
  return {
    conn: {
      async query(text: string, params: unknown[] = []) {
        fake.calls.push({ text, params, conn });
        if (/^(BEGIN|COMMIT|ROLLBACK)$/.test(text) || text.includes("set_config(")) return { rows: [] };
        return { rows: fake.respond(text, params) };
      },
    },
    release: async () => {
      fake.released++;
    },
  };
});
