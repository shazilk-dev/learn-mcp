// The query check's rules (used by test/query-check.test.ts and, from Phase 5,
// the tests of the queries the purchase-order Workflow makes). Kept in a
// plain module so importing them does not run another file's tests.
import type { Call } from "./fake-db";

// Stockroom Inventory's company tables (PLAN.md 2.3; Phase 2 creates them).
export const COMPANY_TABLES = [
  "company_settings",
  "products",
  "suppliers",
  "supplier_products",
  "price_list_imports",
  "stock_movements",
  "stock_on_hand",
  "stock_counts",
  "stock_count_lines",
  "purchase_orders",
  "purchase_order_lines",
  "deliveries",
  "delivery_lines",
  "reminders",
  "order_counters",
  "audit_log",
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

