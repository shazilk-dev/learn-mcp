import type { Query, Row } from "../src/db";

// The Worker tests run inside workerd, which cannot reach a real Postgres. So
// here the database is a FAKE that records every query and its parameters and
// answers with rows the test chose. That lets us check the MCP side: which SQL
// runs, and above all that $1 is always the caller's own company.
// The SQL itself is tested against a real Postgres in test/sql/.
export interface Call {
  text: string;
  params: unknown[];
}

export const fake = {
  calls: [] as Call[],
  // Rows to answer with; by default every query returns no rows, and the
  // "does this company have data?" check says yes.
  respond: (_text: string, _params: unknown[]): Row[] => [],
  reset() {
    this.calls = [];
    this.respond = (text) => (text.includes("AS has") ? [{ has: true }] : []);
  },
};
fake.reset();

export const fakeQuery: Query = async (text, params) => {
  fake.calls.push({ text, params });
  return fake.respond(text, params);
};
