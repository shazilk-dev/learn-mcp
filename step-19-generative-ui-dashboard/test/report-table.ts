import type { Row } from "../src/db";

// A tiny in-memory sales_reports table that answers the report SQL, for the
// Worker tests (they run in workerd, which can't reach a real Postgres). It
// follows the same rule as the real UPDATEs: a row only moves FROM the status
// the statement names. The real SQL is tested in test/sql/reports.test.ts.
const OPEN = ["running", "awaiting_confirmation", "awaiting_approval"];
export const table = {
  // NOT reassigned: tests keep a reference to this array.
  rows: [] as Row[],
  pageReads: 0,
  reset() {
    this.rows.length = 0;
    this.pageReads = 0;
  },
  at: (org: unknown, id: unknown) => table.rows.find((r) => r.org_id === org && r.report_id === id),
  reportRow: (row: Row): Row => ({
    from_month: "2026-01", months: 12, progress: 0, report: null, approved_by: null, stop_reason: null,
    created_at: "2026-12-10T00:00:00Z", updated_at: "2026-12-10T00:00:00Z", published_at: null, ...row,
  }),
  answer: (sql: string, p: unknown[]): Row[] => answer(sql, p),
};
const move = (org: unknown, id: unknown, from: string[], change: Row) => {
  const r = table.at(org, id);
  if (r && from.includes(String(r.status))) {
    Object.assign(r, change, { updated_at: "2026-12-10T00:30:00Z" });
    return [{ report_id: id }];
  }
  return [];
};

function answer(sql: string, p: unknown[]): Row[] {
  const reports = table.rows;
  if (sql.includes("pg_advisory_xact_lock")) return [];
  if (sql.includes("INSERT INTO sales_reports")) {
    reports.push(table.reportRow({ org_id: p[0], report_id: p[1], year: p[2], from_month: p[3], months: p[4], requested_by: p[5], status: "running", current_step: "starting", created_at: `2026-12-10T00:00:${String(reports.length).padStart(2, "0")}Z` }));
    return [];
  }
  if (sql.includes("SELECT report_id FROM sales_reports")) {
    return reports.filter((r) => r.org_id === p[0] && r.from_month === p[1] && r.months === p[2] && OPEN.includes(String(r.status)));
  }
  if (sql.includes("SELECT requested_by, status FROM sales_reports")) return reports.filter((r) => r.org_id === p[0] && r.report_id === p[1]);
  if (sql.includes("FROM sales_reports") && sql.includes("LIMIT 1")) {
    return reports.filter((r) => r.org_id === p[0] && (p[1] === null || r.report_id === p[1])).slice(-1);
  }
  if (sql.includes("SET current_step = $3, progress = $4")) return move(p[0], p[1], ["running"], { current_step: p[2], progress: p[3] });
  if (sql.includes("SET status = 'awaiting_confirmation'")) return move(p[0], p[1], ["running"], { status: "awaiting_confirmation", current_step: p[2] });
  if (sql.includes("SET status = 'running'")) return move(p[0], p[1], ["awaiting_confirmation"], { status: "running", current_step: "confirmed, starting to read" });
  if (sql.includes("status = 'awaiting_approval', current_step")) return move(p[0], p[1], ["running"], { report: JSON.parse(String(p[2])), status: "awaiting_approval", current_step: "waiting for an admin to approve", progress: 100 });
  if (sql.includes("status = 'published'")) return move(p[0], p[1], ["awaiting_approval"], { status: "published", approved_by: p[2], current_step: "published", published_at: "2026-12-10T01:00:00Z" });
  if (sql.includes("SET status = $3, stop_reason = $4")) return move(p[0], p[1], OPEN, { status: p[2], stop_reason: p[3], current_step: p[4] });
  // One page of fake sales: the first month of the page only.
  const month = typeof p[1] === "string" ? p[1].slice(0, 7) : "";
  if (sql.includes("to_char(o.order_date, 'YYYY-MM') AS month")) {
    table.pageReads++;
    return [{ month, orders: 2, revenue: 1000 }];
  }
  if (sql.includes("FROM order_items i") && sql.includes("p.name")) return [{ id: 1, name: "Sella Rice 5kg", quantity: 4, revenue: 600 }, { id: 2, name: "Desi Ghee 1kg", quantity: 1, revenue: 400 }];
  if (sql.includes("c.name")) return [{ id: 4, name: "City Mart", orders: 2, revenue: 1000 }];
  return [];
}
