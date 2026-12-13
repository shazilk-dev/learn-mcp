// THE DATA MATRIX (book lessons 19.8 to 19.12): two companies, one row in every
// table each, and the Worker's role (app_connector) trying to read, write,
// change and link across them. Everything runs in a transaction that is rolled
// back at the end.
//
//   Company A: a normal shop.
//   Company B: its rival, whose names all carry the word SECRET. A must never
//              see that word in anything.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { connect, requireMigrations } from "./db";
import { buildCompany, COMPANY_TABLES, COMPANY_VIEWS, type CompanyIds } from "./fixtures";

const db = connect();
const A = "iso-company-a";
const B = "iso-company-b";
let a: CompanyIds;
let b: CompanyIds;

beforeAll(async () => {
  await db.client.connect();
  await requireMigrations(db.sql, "0006_audit_log.sql");
});
afterAll(() => db.client.end());
beforeEach(async () => {
  await db.client.query("BEGIN");
  a = await buildCompany(db.sql, A, "Amber");
  b = await buildCompany(db.sql, B, "SECRET");
});
afterEach(() => db.client.query("ROLLBACK"));

describe("reads: each company sees all of its own rows and none of the other's", () => {
  for (const table of [...COMPANY_TABLES, ...COMPANY_VIEWS]) {
    it(table, async () => {
      // Counted by the owner first (the owner skips row-level security).
      const truth = await db.one(`SELECT count(*) FILTER (WHERE org_id = $1)::int AS a, count(*) FILTER (WHERE org_id = $2)::int AS b FROM ${table}`, [A, B]);
      expect(truth.a).toBeGreaterThan(0);
      await db.asConnector();

      // No company set: nothing matches, the database fails closed.
      expect((await db.one(`SELECT count(*)::int AS n FROM ${table}`)).n, "no company set").toBe(0);

      for (const [org, expected] of [[A, truth.a], [B, truth.b]] as const) {
        await db.setCompany(org);
        const seen = await db.one(`SELECT count(*)::int AS n, count(*) FILTER (WHERE org_id <> $1)::int AS other FROM ${table}`, [org]);
        expect(seen.other, `${org} sees another company's row`).toBe(0);
        expect(seen.n, `${org} sees all of its own rows`).toBe(expected);
      }
    });
  }

  it("nothing company A can read anywhere contains company B's names", async () => {
    await db.asConnector();
    await db.setCompany(A);
    for (const table of [...COMPANY_TABLES, ...COMPANY_VIEWS]) {
      const rows = await db.sql(`SELECT row_to_json(t)::text AS j FROM ${table} t`);
      for (const r of rows) expect(String(r.j), table).not.toMatch(/secret/i);
    }
  });

  it("asking for B's rows BY THEIR IDS, as A, finds nothing (the same as an id that doesn't exist)", async () => {
    await db.asConnector();
    await db.setCompany(A);
    expect(await db.sql("SELECT * FROM products WHERE id = $1", [b.productId])).toEqual([]);
    expect(await db.sql("SELECT * FROM purchase_orders WHERE id = $1", [b.submittedPoId])).toEqual([]);
    expect(await db.sql("SELECT * FROM stock_on_hand WHERE product_id = $1", [b.productId])).toEqual([]);
    // Both have a PO-0001; A gets only its own.
    const mine = await db.sql("SELECT org_id, note FROM purchase_orders WHERE po_number = 'PO-0001'");
    expect(mine).toEqual([{ org_id: A, note: "Amber order note" }]);
  });
});

// One INSERT per table, writing a row FOR COMPANY B (with B's own ids, so only
// the company rule can refuse it).
const INSERTS: Record<(typeof COMPANY_TABLES)[number], (x: CompanyIds) => [string, unknown[]]> = {
  company_settings: (x) => ["INSERT INTO company_settings (org_id) VALUES ($1) ON CONFLICT DO NOTHING", [x.org]],
  products: (x) => ["INSERT INTO products (org_id, sku, name, category, unit) VALUES ($1, 'NEW-1', 'New', 'Rice', 'bag')", [x.org]],
  suppliers: (x) => ["INSERT INTO suppliers (org_id, name, whatsapp) VALUES ($1, 'New Supplier', '+923000000098')", [x.org]],
  supplier_products: (x) => ["INSERT INTO supplier_products (org_id, supplier_id, product_id, unit_cost_paisa) VALUES ($1, $2, $3, 100) ON CONFLICT DO NOTHING", [x.org, x.supplierId, x.productId]],
  stock_movements: (x) => ["INSERT INTO stock_movements (org_id, product_id, qty_change, kind, created_by) VALUES ($1, $2, 5, 'receipt', 'u')", [x.org, x.productId]],
  stock_counts: (x) => ["INSERT INTO stock_counts (org_id, counted_by) VALUES ($1, 'u')", [x.org]],
  stock_count_lines: (x) => ["INSERT INTO stock_count_lines (org_id, count_id, product_id, expected, counted) VALUES ($1, $2, $3, 1, 1) ON CONFLICT DO NOTHING", [x.org, x.countId, x.productId]],
  order_counters: (x) => ["INSERT INTO order_counters (org_id, next_no) VALUES ($1, 1) ON CONFLICT DO NOTHING", [x.org]],
  purchase_orders: (x) => ["INSERT INTO purchase_orders (org_id, po_number, supplier_id, status, created_by, submitted_by, submitted_at) VALUES ($1, 'PO-0009', $2, 'submitted', 'u', 'u', now())", [x.org, x.supplierId]],
  purchase_order_lines: (x) => ["INSERT INTO purchase_order_lines (org_id, po_id, product_id, qty_ordered, unit_cost_paisa) VALUES ($1, $2, $3, 1, 1) ON CONFLICT DO NOTHING", [x.org, x.draftPoId, x.productId]],
  deliveries: (x) => ["INSERT INTO deliveries (org_id, po_id, received_by) VALUES ($1, $2, 'u')", [x.org, x.submittedPoId]],
  delivery_lines: (x) => ["INSERT INTO delivery_lines (org_id, delivery_id, product_id, qty_received) VALUES ($1, $2, $3, 1) ON CONFLICT DO NOTHING", [x.org, x.deliveryId, x.productId]],
  reminders: (x) => ["INSERT INTO reminders (org_id, po_id, kind, due_at) VALUES ($1, $2, 'delivery_due', now())", [x.org, x.submittedPoId]],
  price_list_imports: (x) => ["INSERT INTO price_list_imports (org_id, supplier_id, imported_by, csv_sha256, rows_applied, rows_rejected) VALUES ($1, $2, 'u', $3, 0, 0)", [x.org, x.supplierId, "b".repeat(64)]],
  audit_log: (x) => ["INSERT INTO audit_log (org_id, actor_kind, actor, action, outcome, request_id, ms) VALUES ($1, 'user', 'u', 'show_stock', 'ok', 'r', 1)", [x.org]],
};

describe("writes: WITH CHECK refuses a row for another company", () => {
  for (const table of COMPANY_TABLES) {
    it(table, async () => {
      await db.asConnector();
      // As A, writing B's row: refused.
      await db.setCompany(A);
      const [text, params] = INSERTS[table](b);
      expect((await db.refused(text, params)).message).toMatch(/row-level security/);
      // With no company set: refused too.
      await db.setCompany(null);
      expect((await db.refused(text, params)).message).toMatch(/row-level security/);
      // The same statement for its OWN company works, so the refusal above
      // really was the company rule and not a mistake in the statement.
      await db.setCompany(B);
      await db.sql(text, params);
    });
  }
});

describe("changes: a company can't touch the other's rows, or hand its own over", () => {
  const updatable = ["company_settings", "products", "suppliers", "supplier_products", "order_counters", "purchase_orders", "purchase_order_lines", "reminders"];

  for (const table of updatable) {
    it(`${table}: updating B's rows as A changes nothing`, async () => {
      await db.asConnector();
      await db.setCompany(A);
      expect(await db.changed(`UPDATE ${table} SET org_id = org_id WHERE org_id = $1`, [B])).toBe(0);
    });
  }

  it("deleting B's order lines as A deletes nothing", async () => {
    await db.asConnector();
    await db.setCompany(A);
    expect(await db.changed("DELETE FROM purchase_order_lines WHERE org_id = $1", [B])).toBe(0);
    await db.asOwner();
    expect((await db.one("SELECT count(*)::int AS n FROM purchase_order_lines WHERE org_id = $1", [B])).n).toBe(2);
  });

  it("moving its own row to the other company is refused", async () => {
    await db.asConnector();
    await db.setCompany(A);
    expect((await db.refused("UPDATE company_settings SET org_id = $1", [B])).message).toMatch(/row-level security/);
    expect((await db.refused("UPDATE reminders SET org_id = $1", [B])).message).toMatch(/row-level security/);
  });

  it("can't point at the other company's product or supplier, even knowing its id (the company is in every key)", async () => {
    await db.asConnector();
    await db.setCompany(A);
    const linkProduct = await db.refused("INSERT INTO supplier_products (org_id, supplier_id, product_id, unit_cost_paisa) VALUES ($1, $2, $3, 100)", [A, a.supplierId, b.productId]);
    expect(linkProduct.code).toBe("23503"); // foreign key: (A, B's product) does not exist
    const sell = await db.refused("INSERT INTO stock_movements (org_id, product_id, qty_change, kind, created_by) VALUES ($1, $2, 1, 'receipt', 'u')", [A, b.productId]);
    expect(sell.code).toBe("23503");
    const order = await db.refused("INSERT INTO purchase_orders (org_id, po_number, supplier_id, created_by) VALUES ($1, 'PO-0010', $2, 'u')", [A, b.supplierId]);
    expect(order.code).toBe("23503");
  });
});
