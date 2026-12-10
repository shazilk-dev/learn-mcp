// Step 13 against a REAL Postgres: your test database (DATABASE_URL in
// .dev.vars, the OWNER string; run npm run db:migrate first). The report code
// runs as app_connector, like the Worker and the Workflow, so row-level
// security applies. Every test runs inside BEGIN ... ROLLBACK.
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { copyDemoData } from "../../db/seed";
import type { Query } from "../../src/db";
import {
  PROGRESS_SQL,
  PUBLISH_SQL,
  QUARTERS,
  SAVE_REPORT_SQL,
  STOP_SQL,
  buildReport,
  findReport,
  readQuarter,
  runOwner,
  startReport,
} from "../../src/reports";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("Set DATABASE_URL (the OWNER string of your test database; see .dev.vars.example) in .dev.vars, then run npm run db:migrate and npm run test:sql.");

const client = new pg.Client({ connectionString: url });
const query: Query = async (text, params) => (await client.query(text, params)).rows;

const A = "it-report-a";
const B = "it-report-b";
const RUN = "0b9d7c2e-1c2a-4f6e-9a51-2a4c1e7f3b10";
const asCompany = async (org: string) => {
  await client.query("SET LOCAL ROLE app_connector");
  await client.query("SELECT set_config('app.tenant_id', $1, true)", [org]);
};
const asOwner = () => client.query("RESET ROLE");
// A failing statement inside a test's transaction must not end it: wrap it in a savepoint.
async function fails(sql: string, params: unknown[]) {
  await client.query("SAVEPOINT try");
  try {
    await client.query(sql, params);
    await client.query("RELEASE SAVEPOINT try");
    return null;
  } catch (error) {
    await client.query("ROLLBACK TO SAVEPOINT try");
    return (error as { code?: string }).code ?? "error";
  }
}

beforeAll(() => client.connect());
afterAll(() => client.end());
beforeEach(async () => {
  await client.query("BEGIN");
  const copy = async (text: string, params: unknown[]) => (await client.query(text, params)).rowCount ?? 0;
  await copyDemoData(copy, A);
  await copyDemoData(copy, B);
  await asCompany(A);
});
afterEach(() => client.query("ROLLBACK"));

describe("reading the year in quarterly pages", () => {
  it("the four pages add up to exactly the year's totals in the database", async () => {
    const pages = [];
    for (const q of QUARTERS) pages.push(await readQuarter(query, A, 2026, q));
    const report = buildReport(2026, pages);

    const [truth] = await query(
      `SELECT count(DISTINCT o.order_id)::int AS orders, round(sum(i.quantity * i.unit_price), 2)::float8 AS revenue
       FROM orders o JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
       WHERE o.org_id = $1 AND o.order_date >= '2026-01-01' AND o.order_date < '2027-01-01'`,
      [A],
    );
    expect(report.total_orders).toBe(truth!.orders);
    expect(report.total_revenue).toBeCloseTo(Number(truth!.revenue), 2);
    expect(report.total_orders).toBeGreaterThan(100); // the demo year is really there
    expect(report.months).toHaveLength(12);
    expect(report.top_products).toHaveLength(5);
    expect(report.top_customers).toHaveLength(5);

    const [topProduct] = await query(
      `SELECT p.name FROM order_items i
       JOIN orders o ON o.org_id = i.org_id AND o.order_id = i.order_id
       JOIN products p ON p.org_id = i.org_id AND p.product_id = i.product_id
       WHERE i.org_id = $1 AND o.order_date >= '2026-01-01' AND o.order_date < '2027-01-01'
       GROUP BY p.product_id, p.name ORDER BY sum(i.quantity * i.unit_price) DESC, p.product_id LIMIT 1`,
      [A],
    );
    expect(report.top_products[0]!.name).toBe(topProduct!.name);
  });

  it("a December 2025 order belongs to 2025, not to Q1 of 2026", async () => {
    const q1 = await readQuarter(query, A, 2026, 1);
    expect(q1.months.every((m) => m.month >= "2026-01" && m.month <= "2026-03")).toBe(true);
    const q4of2025 = await readQuarter(query, A, 2025, 4);
    expect(q4of2025.months.map((m) => m.month)).toEqual(["2025-12"]);
  });

  it("reads only the caller's company, even as the owner of the data asks for another one", async () => {
    // Company A's session asking for B's id: row-level security returns nothing.
    const page = await readQuarter(query, B, 2026, 1);
    expect(page).toEqual({ quarter: 1, months: [], products: [], customers: [] });
  });
});

describe("the sales_reports row", () => {
  it("starts once per year: a second start for the same open year returns the first run", async () => {
    expect(await startReport(query, A, "u1", RUN, 2026)).toEqual({ reportId: RUN, alreadyStarted: false });
    expect(await startReport(query, A, "u1", crypto.randomUUID(), 2026)).toEqual({ reportId: RUN, alreadyStarted: true });
    // Even code that skips the check can't open a second one: the unique index refuses it.
    expect(await fails("INSERT INTO sales_reports (org_id, report_id, year, requested_by) VALUES ($1, $2, 2026, 'u1')", [A, crypto.randomUUID()])).toBe("23505");
    // Another year, or the same year once the first has ended, is fine.
    expect((await startReport(query, A, "u1", crypto.randomUUID(), 2025)).alreadyStarted).toBe(false);
    await query(STOP_SQL, [A, RUN, "expired", "too late", "expired"]);
    expect((await startReport(query, A, "u1", crypto.randomUUID(), 2026)).alreadyStarted).toBe(false);
  });

  it("every step's UPDATE is safe to run twice, and only moves forward", async () => {
    await startReport(query, A, "u1", RUN, 2026);
    await query(PROGRESS_SQL, [A, RUN, "reading Q1 of 2026"]);
    const report = JSON.stringify(buildReport(2026, []));

    await query(SAVE_REPORT_SQL, [A, RUN, report]);
    await query(SAVE_REPORT_SQL, [A, RUN, report]); // a retried save
    // A late progress note from a replayed read does not move it back.
    await query(PROGRESS_SQL, [A, RUN, "reading Q4 of 2026"]);
    expect(await findReport(query, A, RUN)).toMatchObject({ status: "awaiting_approval", current_step: "waiting for an admin to approve" });

    await query(PUBLISH_SQL, [A, RUN, "admin-1"]);
    await query(PUBLISH_SQL, [A, RUN, "admin-2"]); // a retried publish changes nothing
    await query(STOP_SQL, [A, RUN, "refused", "too late", "refused"]); // nor can it be refused afterwards
    const published = await findReport(query, A, RUN);
    expect(published).toMatchObject({ status: "published", approved_by: "admin-1", stop_reason: null, year: 2026 });
    expect(published!.report?.months).toHaveLength(12);
    expect(published!.published_at).toMatch(/^\d{4}-\d\d-\d\dT/);
  });

  it("can't be published without the report and an approver (a check constraint)", async () => {
    await startReport(query, A, "u1", RUN, 2026);
    await asOwner();
    expect(await fails("UPDATE sales_reports SET status = 'published' WHERE org_id = $1 AND report_id = $2", [A, RUN])).toBe("23514");
  });

  it("the run's owner check sees who started it", async () => {
    await startReport(query, A, "u1", RUN, 2026);
    expect(await runOwner(query, A, RUN)).toEqual({ requestedBy: "u1", status: "running" });
    expect(await runOwner(query, A, crypto.randomUUID())).toBeNull();
  });
});

describe("row-level security on sales_reports", () => {
  it("another company sees nothing, changes nothing and can't write rows for A", async () => {
    await startReport(query, A, "u1", RUN, 2026);
    await asOwner();
    await asCompany(B);
    expect(await findReport(query, B, RUN)).toBeNull();
    expect(await findReport(query, A, RUN)).toBeNull(); // even naming A: the policy hides A's row
    expect(await runOwner(query, A, RUN)).toBeNull();
    expect((await client.query(SAVE_REPORT_SQL, [A, RUN, "{}"])).rowCount).toBe(0);
    expect((await client.query(STOP_SQL, [A, RUN, "refused", "x", "refused"])).rowCount).toBe(0);
    expect(await fails("INSERT INTO sales_reports (org_id, report_id, year, requested_by) VALUES ($1, $2, 2024, 'evil')", [A, crypto.randomUUID()])).toBe("42501");

    await asOwner();
    await asCompany(A);
    expect(await findReport(query, A, RUN)).toMatchObject({ status: "running", requested_by: "u1" });
  });

  it("with no company set, the Worker's role sees no report at all", async () => {
    await startReport(query, A, "u1", RUN, 2026);
    await asOwner();
    await client.query("SET LOCAL ROLE app_connector");
    await client.query("SELECT set_config('app.tenant_id', '', true)");
    expect(await query("SELECT * FROM sales_reports", [])).toEqual([]);
  });

  it("the Worker's role can't delete or empty the reports table", async () => {
    await startReport(query, A, "u1", RUN, 2026);
    expect(await fails("DELETE FROM sales_reports WHERE org_id = $1", [A])).toBe("42501");
    expect(await fails("TRUNCATE sales_reports", [])).toBe("42501");
  });

  it("the table has row-level security forced on, like every business table", async () => {
    await asOwner();
    const [t] = await query("SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE relname = 'sales_reports'", []);
    expect(t).toEqual({ relrowsecurity: true, relforcerowsecurity: true });
  });
});
