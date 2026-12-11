import { z } from "zod";
import type { Query } from "./db";

// Step 13's database work and the report maths, generalised in step 14 from
// "one calendar year" to "a period of 1 to 36 whole months". Same rules as
// orders.ts and imports.ts: fixed SQL, values as parameters, `org_id = $1` in
// every query on top of row-level security, and every function runs inside
// ONE forTenant transaction. Nothing here knows about Workflows or Tasks:
// report-workflow.ts calls it from its steps, report-tools.ts and tasks.ts from
// the tools and the task methods.

// ---- The period: whole months, read in pages of up to 3 months ---------------
//
// A page is (at most) one quarter of the period. The database adds up the page
// (GROUP BY), so a step gets back a few dozen small rows instead of every
// order. That keeps each step's saved result far below the 1 MiB limit and its
// CPU time tiny (the free plan gives a step 10 ms of CPU; waiting for the
// database does not count). A 12-month report has 4 pages, an 18-month one 6.

export const MAX_MONTHS = 36;
export const MONTHS_PER_PAGE = 3;

// A period: the first month ("YYYY-MM") and how many months.
export interface Period { fromMonth: string; months: number }

const MONTH = /^(\d{4})-(0[1-9]|1[0-2])$/;
export const monthSchema = z.string().regex(MONTH, "Use the form YYYY-MM, for example 2026-01.");

// "2026-11" plus 3 months = "2027-02". Plain integer maths, no time zones.
export function addMonths(month: string, n: number): string {
  const [, y, m] = MONTH.exec(month)!;
  const index = Number(y) * 12 + (Number(m) - 1) + n;
  return `${Math.floor(index / 12)}-${String((index % 12) + 1).padStart(2, "0")}`;
}
export const lastMonth = (p: Period) => addMonths(p.fromMonth, p.months - 1);
export const pageCount = (p: Period) => Math.ceil(p.months / MONTHS_PER_PAGE);
export const describePeriod = (p: Period) => (p.months === 1 ? p.fromMonth : `${p.fromMonth} to ${lastMonth(p)} (${p.months} months)`);

// [from, to) of page `page` (1, 2, ...), as YYYY-MM-DD dates for the SQL.
export function pageRange(p: Period, page: number): { from: string; to: string } {
  const first = (page - 1) * MONTHS_PER_PAGE;
  const end = Math.min(first + MONTHS_PER_PAGE, p.months);
  return { from: `${addMonths(p.fromMonth, first)}-01`, to: `${addMonths(p.fromMonth, end)}-01` };
}

export const MONTH_TOTALS_SQL = `
SELECT to_char(o.order_date, 'YYYY-MM') AS month,
       count(DISTINCT o.order_id)::int AS orders,
       coalesce(sum(i.quantity * i.unit_price), 0)::float8 AS revenue
FROM orders o
JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
WHERE o.org_id = $1 AND o.order_date >= $2::date AND o.order_date < $3::date
GROUP BY 1
ORDER BY 1`;

// Capped so a huge catalogue can't make a step's result too big (1 MiB per
// step). Stockroom's companies sell a few dozen products, so nothing is cut.
// A company that sold more than 200 different products (or had more than 200
// customers) in one page would get a top 5 built from each page's top 200:
// fine for a summary, and a known limit (NOTES.md).
export const PAGE_ROW_CAP = 200;

export const PRODUCT_TOTALS_SQL = `
SELECT p.product_id::int AS id, p.name,
       sum(i.quantity)::int AS quantity,
       sum(i.quantity * i.unit_price)::float8 AS revenue
FROM order_items i
JOIN orders o   ON o.org_id = i.org_id AND o.order_id = i.order_id
JOIN products p ON p.org_id = i.org_id AND p.product_id = i.product_id
WHERE i.org_id = $1 AND o.order_date >= $2::date AND o.order_date < $3::date
GROUP BY p.product_id, p.name
ORDER BY revenue DESC, p.product_id
LIMIT ${PAGE_ROW_CAP}`;

export const CUSTOMER_TOTALS_SQL = `
SELECT c.customer_id::int AS id, c.name,
       count(DISTINCT o.order_id)::int AS orders,
       sum(i.quantity * i.unit_price)::float8 AS revenue
FROM orders o
JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
JOIN customers c   ON c.org_id = o.org_id AND c.customer_id = o.customer_id
WHERE o.org_id = $1 AND o.order_date >= $2::date AND o.order_date < $3::date
GROUP BY c.customer_id, c.name
ORDER BY revenue DESC, c.customer_id
LIMIT ${PAGE_ROW_CAP}`;

export interface MonthTotal { month: string; orders: number; revenue: number }
export interface ProductTotal { id: number; name: string; quantity: number; revenue: number }
export interface CustomerTotal { id: number; name: string; orders: number; revenue: number }
export interface ReportPage { page: number; months: MonthTotal[]; products: ProductTotal[]; customers: CustomerTotal[] }

// Only READS, so running it twice gives the same page.
export async function readPage(query: Query, orgId: string, period: Period, page: number): Promise<ReportPage> {
  const { from, to } = pageRange(period, page);
  const params = [orgId, from, to];
  const months = (await query(MONTH_TOTALS_SQL, params)).map((r) => ({ month: String(r.month), orders: Number(r.orders), revenue: Number(r.revenue) }));
  const products = (await query(PRODUCT_TOTALS_SQL, params)).map((r) => ({ id: Number(r.id), name: String(r.name), quantity: Number(r.quantity), revenue: Number(r.revenue) }));
  const customers = (await query(CUSTOMER_TOTALS_SQL, params)).map((r) => ({ id: Number(r.id), name: String(r.name), orders: Number(r.orders), revenue: Number(r.revenue) }));
  return { page, months, products, customers };
}

// ---- Building the report (pure: no database, same input = same output) ------

export const TOP_N = 5;

export const reportSchema = z.object({
  year: z.number().int().describe("The year the period starts in"),
  from_month: z.string().describe("First month of the period, YYYY-MM"),
  to_month: z.string().describe("Last month of the period, YYYY-MM"),
  month_count: z.number().int(),
  total_revenue: z.number(),
  total_orders: z.number().int(),
  best_month: z.string().nullable().describe("YYYY-MM with the most revenue, null if there were no sales"),
  months: z.array(z.object({ month: z.string(), orders: z.number().int(), revenue: z.number() })).describe("Every month of the period, including months with no sales"),
  top_products: z.array(z.object({ name: z.string(), quantity: z.number().int(), revenue: z.number() })),
  top_customers: z.array(z.object({ name: z.string(), orders: z.number().int(), revenue: z.number() })),
});
export type SalesReport = z.infer<typeof reportSchema>;

const money = (n: number) => Math.round(n * 100) / 100;

export function buildReport(period: Period, pages: ReportPage[]): SalesReport {
  const byMonth = new Map(pages.flatMap((p) => p.months).map((m) => [m.month, m]));
  const months = Array.from({ length: period.months }, (_, i) => {
    const key = addMonths(period.fromMonth, i);
    const m = byMonth.get(key);
    return { month: key, orders: m?.orders ?? 0, revenue: money(m?.revenue ?? 0) };
  });

  // The same product or customer appears in several pages: add them up by id.
  const add = <T extends { id: number; revenue: number }>(rows: T[], plus: (a: T, b: T) => T) => {
    const total = new Map<number, T>();
    for (const row of rows) total.set(row.id, total.has(row.id) ? plus(total.get(row.id)!, row) : row);
    // Ties are broken by id, so the order never depends on which page came first.
    return [...total.values()].sort((a, b) => b.revenue - a.revenue || a.id - b.id).slice(0, TOP_N);
  };
  const products = add(pages.flatMap((p) => p.products), (a, b) => ({ ...a, quantity: a.quantity + b.quantity, revenue: a.revenue + b.revenue }));
  const customers = add(pages.flatMap((p) => p.customers), (a, b) => ({ ...a, orders: a.orders + b.orders, revenue: a.revenue + b.revenue }));

  const best = months.reduce<(typeof months)[number] | null>((top, m) => (m.revenue > 0 && (!top || m.revenue > top.revenue) ? m : top), null);
  return {
    year: Number(period.fromMonth.slice(0, 4)),
    from_month: period.fromMonth,
    to_month: lastMonth(period),
    month_count: period.months,
    total_revenue: money(months.reduce((sum, m) => sum + m.revenue, 0)),
    total_orders: months.reduce((sum, m) => sum + m.orders, 0),
    best_month: best?.month ?? null,
    months,
    top_products: products.map((p) => ({ name: p.name, quantity: p.quantity, revenue: money(p.revenue) })),
    top_customers: customers.map((c) => ({ name: c.name, orders: c.orders, revenue: money(c.revenue) })),
  };
}

// ---- The report's row in Neon ------------------------------------------------

// Step 14 adds awaiting_confirmation (a long report waits for its starter to
// say yes) and cancelled (stopped by a person, or because its starter left).
export const REPORT_STATUSES = ["running", "awaiting_confirmation", "awaiting_approval", "published", "refused", "failed", "expired", "cancelled"] as const;
export type ReportStatus = (typeof REPORT_STATUSES)[number];
export const OPEN: readonly ReportStatus[] = ["running", "awaiting_confirmation", "awaiting_approval"];
export const FINISHED: readonly ReportStatus[] = ["published", "refused", "failed", "expired", "cancelled"];
const OPEN_SQL = `('running', 'awaiting_confirmation', 'awaiting_approval')`;

// Serialises two start calls for the same period, so the second sees the first.
export const LOCK_PERIOD_SQL = `SELECT pg_advisory_xact_lock(hashtextextended('report:' || $1::text || ':' || $2::text || ':' || $3::text, 0))`;
export const OPEN_REPORT_SQL = `
SELECT report_id FROM sales_reports
WHERE org_id = $1 AND from_month = ($2 || '-01')::date AND months = $3 AND status IN ${OPEN_SQL}`;
export const INSERT_REPORT_SQL = `
INSERT INTO sales_reports (org_id, report_id, year, from_month, months, requested_by)
VALUES ($1, $2, $3, ($4 || '-01')::date, $5, $6)`;

// The same period already open is returned, not started again: a retried tool
// call must not start a second Workflow.
export async function startReport(query: Query, orgId: string, userId: string, reportId: string, period: Period) {
  await query(LOCK_PERIOD_SQL, [orgId, period.fromMonth, period.months]);
  const [open] = await query(OPEN_REPORT_SQL, [orgId, period.fromMonth, period.months]);
  if (open) return { reportId: String(open.report_id), alreadyStarted: true };
  await query(INSERT_REPORT_SQL, [orgId, reportId, Number(period.fromMonth.slice(0, 4)), period.fromMonth, period.months, userId]);
  return { reportId, alreadyStarted: false };
}

const ISO = (column: string) => `to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')`;
export const FIND_REPORT_SQL = `
SELECT report_id, year, to_char(from_month, 'YYYY-MM') AS from_month, months, requested_by, status,
       current_step, progress, report, approved_by, stop_reason,
       ${ISO("created_at")} AS created_at, ${ISO("updated_at")} AS updated_at, ${ISO("published_at")} AS published_at
FROM sales_reports
WHERE org_id = $1 AND ($2::text IS NULL OR report_id = $2::text)
ORDER BY created_at DESC
LIMIT 1`;

export interface ReportRow {
  report_id: string;
  year: number;
  from_month: string;
  months: number;
  requested_by: string;
  status: ReportStatus;
  current_step: string;
  // 0 to 100: how much of the period has been read (100 once saved).
  progress: number;
  report: SalesReport | null;
  approved_by: string | null;
  stop_reason: string | null;
  created_at: string;
  updated_at: string;
  published_at: string | null;
}

// Missing and "another company's" give the SAME answer (null): row-level
// security hides the other company's row, and org_id = $1 does it again.
export async function findReport(query: Query, orgId: string, reportId?: string): Promise<ReportRow | null> {
  const [r] = await query(FIND_REPORT_SQL, [orgId, reportId ?? null]);
  if (!r) return null;
  const parsed = r.report ? reportSchema.safeParse(typeof r.report === "string" ? JSON.parse(r.report) : r.report) : null;
  return {
    report_id: String(r.report_id),
    year: Number(r.year),
    from_month: String(r.from_month),
    months: Number(r.months),
    requested_by: String(r.requested_by),
    status: r.status as ReportStatus,
    current_step: String(r.current_step),
    progress: Number(r.progress ?? 0),
    report: parsed?.success ? parsed.data : null,
    approved_by: r.approved_by ? String(r.approved_by) : null,
    stop_reason: r.stop_reason ? String(r.stop_reason) : null,
    created_at: String(r.created_at),
    updated_at: String(r.updated_at ?? r.created_at),
    published_at: r.published_at ? String(r.published_at) : null,
  };
}
export const periodOf = (row: Pick<ReportRow, "from_month" | "months">): Period => ({ fromMonth: row.from_month, months: row.months });

// ---- Moving a run along (each UPDATE is safe to run twice) -------------------
//
// Every UPDATE names the status it moves FROM. Run twice, the second one finds
// the row already moved and changes nothing. That is what makes a retried step
// harmless, and it is also what makes CANCEL final: once a row is cancelled,
// no step of the run can move it again (not even publish).

export const PROGRESS_SQL = `
UPDATE sales_reports SET current_step = $3, progress = $4, updated_at = now()
WHERE org_id = $1 AND report_id = $2 AND status = 'running'`;
// Step 14: a long report waits for its starter to confirm the size.
export const ASK_CONFIRMATION_SQL = `
UPDATE sales_reports SET status = 'awaiting_confirmation', current_step = $3, updated_at = now()
WHERE org_id = $1 AND report_id = $2 AND status = 'running'`;
export const CONFIRMED_SQL = `
UPDATE sales_reports SET status = 'running', current_step = 'confirmed, starting to read', updated_at = now()
WHERE org_id = $1 AND report_id = $2 AND status = 'awaiting_confirmation'`;
export const SAVE_REPORT_SQL = `
UPDATE sales_reports
SET report = $3::jsonb, status = 'awaiting_approval', current_step = 'waiting for an admin to approve', progress = 100, updated_at = now()
WHERE org_id = $1 AND report_id = $2 AND status = 'running'`;
export const PUBLISH_SQL = `
UPDATE sales_reports
SET status = 'published', approved_by = $3, current_step = 'published', published_at = now(), updated_at = now()
WHERE org_id = $1 AND report_id = $2 AND status = 'awaiting_approval'`;
// Ends a run that has not finished yet: refused, failed, expired or cancelled,
// with a reason. A finished row is left as it is.
export const STOP_SQL = `
UPDATE sales_reports
SET status = $3, stop_reason = $4, current_step = $5, updated_at = now()
WHERE org_id = $1 AND report_id = $2 AND status IN ${OPEN_SQL}
RETURNING report_id`;

// The run's own row, checked at the start of every writing step: it must exist
// in THIS company and have been started by the person in the envelope.
export const OWNER_SQL = `SELECT requested_by, status FROM sales_reports WHERE org_id = $1 AND report_id = $2`;

export async function runOwner(query: Query, orgId: string, reportId: string) {
  const [r] = await query(OWNER_SQL, [orgId, reportId]);
  return r ? { requestedBy: String(r.requested_by), status: r.status as ReportStatus } : null;
}
