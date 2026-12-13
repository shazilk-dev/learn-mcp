// Step 12 against a REAL Postgres: your test database (DATABASE_URL in
// .dev.vars, the OWNER string; run npm run db:migrate first). The import code
// runs as app_connector, like the Worker, so row-level security applies.
// Every test runs inside BEGIN ... ROLLBACK, so nothing is left behind.
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { copyDemoData } from "../../db/seed";
import type { Query } from "../../src/db";
import type { ImportRow } from "../../src/import-rules";
import { giveUpBatch, importBatch, importStatus, startImport } from "../../src/imports";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("Set DATABASE_URL (the OWNER string of your test database; see .dev.vars.example) in .dev.vars, then run npm run db:migrate and npm run test:sql.");

const client = new pg.Client({ connectionString: url });
const query: Query = async (text, params) => (await client.query(text, params)).rows;

const A = "it-import-a";
const B = "it-import-b";
const asCompany = async (org: string) => {
  await client.query("SET LOCAL ROLE app_connector");
  await client.query("SELECT set_config('app.tenant_id', $1, true)", [org]);
};
const asOwner = () => client.query("RESET ROLE");
const count = async (sql: string, params: unknown[]) => Number((await query(sql, params))[0]?.n);

let customer = "";
let product = "";
let listPrice = 0;

beforeAll(() => client.connect());
afterAll(() => client.end());
beforeEach(async () => {
  await client.query("BEGIN");
  await copyDemoData(async (text, params) => (await client.query(text, params)).rowCount ?? 0, A);
  customer = String((await query("SELECT name FROM customers WHERE org_id = $1 ORDER BY customer_id LIMIT 1", [A]))[0]!.name);
  const [p] = await query("SELECT name, list_price::float8 AS price FROM products WHERE org_id = $1 ORDER BY product_id LIMIT 1", [A]);
  product = String(p!.name);
  listPrice = Number(p!.price);
  await asCompany(A);
});
afterEach(() => client.query("ROLLBACK"));

const row = (n: number, over: Partial<ImportRow> = {}): ImportRow => ({ n, customer, product, quantity: "2", order_date: "2026-01-15", unit_price: "", ...over });
const allowed = async () => true;
const run = (rows: ImportRow[], may = allowed) => importBatch(query, A, "u1", "imp-1", rows, may, "2026-12-10");
const start = (total: number) => startImport(query, A, "u1", "imp-1", "hash-1", total);

describe("bulk import on real Postgres", () => {
  it("creates numbered orders with their line, at the list price or the given one", async () => {
    await start(3);
    const before = await count("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [A]);
    expect(await run([row(1), row(2, { unit_price: "12.50" }), row(3, { customer: "Nobody At All" })])).toEqual({ outcome: "written", imported: 2, failed: 1 });
    expect(await count("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [A])).toBe(before + 2);
    const lines = await query(
      `SELECT r.row_no, i.unit_price::float8 AS price, o.created_by FROM import_rows r
       JOIN orders o ON o.org_id = r.org_id AND o.order_id = r.order_id
       JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
       WHERE r.org_id = $1 ORDER BY r.row_no`,
      [A],
    );
    expect(lines).toEqual([
      { row_no: 1, price: listPrice, created_by: null },
      { row_no: 2, price: 12.5, created_by: null },
    ]);
  });

  it("adds nothing when a batch is delivered twice", async () => {
    await start(2);
    await run([row(1), row(2)]);
    const orders = await count("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [A]);
    expect(await run([row(1), row(2)])).toEqual({ outcome: "written", imported: 0, failed: 0 });
    expect(await count("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [A])).toBe(orders);
  });

  it("stops the import when the user may no longer import", async () => {
    await start(2);
    await run([row(1)]);
    expect(await run([row(2)], async () => false)).toEqual({ outcome: "refused" });
    expect(await importStatus(query, A, "u1", "imp-1")).toMatchObject({ state: "stopped", rows_done: 1, rows_not_imported_yet: 1 });
  });

  it("recognises the same file, and finishes a dead-lettered import", async () => {
    await start(1);
    expect(await startImport(query, A, "u1", "imp-2", "hash-1", 1)).toMatchObject({ importId: "imp-1", alreadyStarted: true });
    await giveUpBatch(query, A, "u1", "imp-1", [row(1)]);
    expect(await importStatus(query, A, "u1")).toMatchObject({ finished: true, rows_failed: 1 });
    // It imported nothing, so the same file may be sent again.
    expect(await startImport(query, A, "u1", "imp-3", "hash-1", 1)).toMatchObject({ alreadyStarted: false });
  });

  it("hides one company's import from another, and from another person", async () => {
    await start(1);
    await run([row(1)]);
    expect(await importStatus(query, A, "u2", "imp-1")).toBeNull();
    await asOwner();
    await asCompany(B);
    expect(await importStatus(query, B, "u1", "imp-1")).toBeNull();
    expect(await importBatch(query, B, "u1", "imp-1", [row(1)], allowed, "2026-12-10")).toEqual({ outcome: "unknown_import" });
    // Even a query that forgot the company filter sees nothing of A.
    expect(await count("SELECT count(*)::int AS n FROM imports", [])).toBe(0);
    expect(await count("SELECT count(*)::int AS n FROM import_rows", [])).toBe(0);
  });

  it("does not let the Worker's role rewrite a row's outcome", async () => {
    await start(1);
    await run([row(1)]);
    await expect(client.query("UPDATE import_rows SET status = 'failed' WHERE org_id = $1", [A])).rejects.toThrow(/permission denied/);
  });
});
