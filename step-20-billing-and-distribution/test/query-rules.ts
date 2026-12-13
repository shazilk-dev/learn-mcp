// The query check's rules (used by test/query-check.test.ts and, from step 13,
// test/reports.test.ts for the queries the report Workflow makes). Kept in a
// plain module so importing them does not run another file's tests.
import type { Call } from "./fake-db";

export const COMPANY_TABLES = [
  "customers",
  "categories",
  "products",
  "orders",
  "order_items",
  "order_counters",
  "tenants",
  "company_settings",
  "company_playbook",
  "imports",
  "import_rows",
  "sales_reports",
  "company_billing",
  "checkout_sessions",
  "stripe_events",
  "staging.flat_sales",
  "staging.sales_1nf",
  "staging.orders_2nf",
  "staging.order_lines_2nf",
];
export const TOUCHES_COMPANY_TABLE = new RegExp(`\\b(FROM|JOIN|INTO|UPDATE)\\s+(${COMPANY_TABLES.join("|").replaceAll(".", "\\.")})\\b`, "i");

// The rule, as one function the planted-bug runs can point at.
export function queryProblems(calls: Call[], company: unknown): string[] {
  const problems: string[] = [];
  for (const { text, params } of calls) {
    if (!TOUCHES_COMPANY_TABLE.test(text)) continue; // e.g. describe_schema reads Postgres's own catalog
    const sql = text.replace(/\s+/g, " ").trim();
    const filters = /\borg_id = \$1\b/.test(sql);
    const insertsOwnCompany = /^INSERT INTO \S+ \(org_id,/.test(sql) && /(VALUES \(\$1,|SELECT \$1,)/.test(sql);
    if (!filters && !insertsOwnCompany) problems.push(`no company filter: ${sql.slice(0, 120)}`);
    if (params[0] !== company) problems.push(`$1 is not the caller's company: ${sql.slice(0, 120)}`);
  }
  return problems;
}

// Walks the statements in order, like the connection saw them, and reports any
// query that ran outside a forTenant transaction with the company set.
export function outsideTransaction(calls: Call[]): string[] {
  const problems: string[] = [];
  // Each connection has its own transaction state: a company set on one
  // connection means nothing to a query sent on another.
  const state = new Map<number | undefined, { inTransaction: boolean; companySet: boolean }>();
  for (const { text, conn } of calls) {
    const s = state.get(conn) ?? { inTransaction: false, companySet: false };
    state.set(conn, s);
    if (text === "BEGIN") Object.assign(s, { inTransaction: true, companySet: false });
    else if (text === "COMMIT" || text === "ROLLBACK") Object.assign(s, { inTransaction: false, companySet: false });
    else if (text.includes("set_config('app.tenant_id'")) s.companySet = s.inTransaction;
    else if (!s.inTransaction || !s.companySet) problems.push(`ran outside forTenant: ${text.replace(/\s+/g, " ").trim().slice(0, 120)}`);
  }
  return problems;
}

