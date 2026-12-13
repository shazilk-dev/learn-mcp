// The demo data tells the stories the plan asks for (PLAN.md Phase 2), and the
// second company sees none of it. Seeds into fresh company ids inside a
// transaction that is rolled back.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { connect, requireMigrations } from "./db";
import { seedCompany, type Run } from "../../db/seed";
import { KARACHI_KIRYANA, NOOR_TRADERS } from "../../db/seed-data";

const db = connect();
const NOOR = "seed-test-noor";
const KARACHI = "seed-test-karachi";
const run: Run = async (text, params) => (await db.client.query(text, params)).rows;

beforeAll(async () => {
  await db.client.connect();
  await requireMigrations(db.sql, "0006_audit_log.sql");
});
afterAll(() => db.client.end());
beforeEach(async () => {
  await db.client.query("BEGIN");
  await seedCompany(run, NOOR, NOOR_TRADERS);
  await seedCompany(run, KARACHI, KARACHI_KIRYANA);
  await db.asConnector();
  await db.setCompany(NOOR);
});
afterEach(() => db.client.query("ROLLBACK"));

// Stock, reorder point and days of cover (on hand / average daily sales over
// the last 28 days), as the Worker would compute them.
async function stock(sku: string) {
  return db.one(
    `SELECT s.on_hand::int AS on_hand, p.reorder_point,
            s.on_hand / nullif((SELECT -sum(m.qty_change)::numeric / 28 FROM stock_movements m
                                WHERE m.org_id = p.org_id AND m.product_id = p.id AND m.kind = 'sale' AND m.created_at > now() - interval '28 days'), 0) AS days
     FROM products p JOIN stock_on_hand s ON s.org_id = p.org_id AND s.product_id = p.id
     WHERE p.org_id = $1 AND p.sku = $2`,
    [NOOR, sku],
  );
}

describe("Noor Traders (demo)", () => {
  it("has about 60 products and 12 suppliers with different terms", async () => {
    const counts = await db.one("SELECT (SELECT count(*) FROM products)::int AS p, (SELECT count(*) FROM suppliers)::int AS s, (SELECT count(DISTINCT (payment_days, return_window_days, lead_time_days)) FROM suppliers)::int AS terms");
    expect(counts).toEqual({ p: 60, s: 12, terms: 12 });
  });

  it("every product has exactly one preferred supplier with a price", async () => {
    const rows = await db.sql("SELECT p.sku FROM products p LEFT JOIN supplier_products sp ON sp.org_id = p.org_id AND sp.product_id = p.id AND sp.preferred GROUP BY p.sku HAVING count(sp.*) <> 1");
    expect(rows).toEqual([]);
  });

  it("six weeks of history, sales entered once a day at closing time", async () => {
    const span = await db.one(
      "SELECT count(DISTINCT reference)::int AS closings, min(created_at AT TIME ZONE 'Asia/Karachi')::time AS t1, max(created_at AT TIME ZONE 'Asia/Karachi')::time AS t2 FROM stock_movements WHERE kind = 'sale'",
    );
    expect(span).toEqual({ closings: 42, t1: "21:30:00", t2: "21:30:00" });
  });

  it("cooking oil is the fast item running low: above zero, below its reorder point, under two days left", async () => {
    const oil = await stock("OIL-COOK-5L");
    expect(oil.on_hand).toBeGreaterThan(0);
    expect(oil.on_hand).toBeLessThan(Number(oil.reorder_point));
    expect(Number(oil.days)).toBeLessThan(2);
  });

  it("Royal Leaf tea is the slow brand that was over-ordered: far over 60 days of stock", async () => {
    expect(Number((await stock("TEA-ROY-950")).days)).toBeGreaterThan(60);
  });

  it("garam masala is out, and is on the open draft order", async () => {
    expect((await stock("MAS-GAR-100")).on_hand).toBe(0);
    const line = await db.one("SELECT po.status FROM purchase_order_lines l JOIN purchase_orders po ON po.org_id = l.org_id AND po.id = l.po_id JOIN products p ON p.org_id = l.org_id AND p.id = l.product_id WHERE p.sku = 'MAS-GAR-100'");
    expect(line.status).toBe("draft");
  });

  it("most of the shop is fine: only a handful of products are at or below their reorder point", async () => {
    const low = await db.one("SELECT count(*)::int AS n FROM products p JOIN stock_on_hand s ON s.org_id = p.org_id AND s.product_id = p.id WHERE s.on_hand <= p.reorder_point");
    expect(low.n).toBeGreaterThanOrEqual(2);
    expect(low.n).toBeLessThanOrEqual(6);
  });

  it("no product is below zero", async () => {
    expect(Number((await db.one("SELECT min(on_hand) AS m FROM stock_on_hand")).m)).toBeGreaterThanOrEqual(0);
  });

  it("orders in every stage, with the reminders that go with them", async () => {
    const orders = await db.sql("SELECT po_number, status, approved_by FROM purchase_orders ORDER BY po_number");
    expect(orders.map((o) => o.status).sort()).toEqual(["approved", "draft", "received", "submitted"]);
    const reminders = await db.sql("SELECT kind FROM reminders WHERE resolved_at IS NULL ORDER BY kind");
    expect(reminders.map((r) => r.kind)).toEqual(["approval_pending", "delivery_overdue", "shortage_claim"]);
  });

  it("the late oil order is above the approval limit, so the OWNER approved it", async () => {
    const row = await db.one(
      `SELECT po.approved_by, sum(l.qty_ordered * l.unit_cost_paisa) > cs.approval_limit_paisa AS above_limit
       FROM purchase_orders po JOIN purchase_order_lines l ON l.org_id = po.org_id AND l.po_id = po.id
       JOIN company_settings cs ON cs.org_id = po.org_id
       WHERE po.status = 'approved' GROUP BY po.approved_by, cs.approval_limit_paisa`,
    );
    expect(row).toEqual({ approved_by: "demo-owner", above_limit: true });
  });

  it("the short rice delivery: 8 of 10 bags received, 2 short, and only the 8 went into stock", async () => {
    const line = await db.one(
      `SELECT dl.qty_received, dl.qty_short, po.po_number FROM delivery_lines dl
       JOIN deliveries d ON d.org_id = dl.org_id AND d.id = dl.delivery_id
       JOIN purchase_orders po ON po.org_id = d.org_id AND po.id = d.po_id
       JOIN products p ON p.org_id = dl.org_id AND p.id = dl.product_id WHERE p.sku = 'RICE-BAS-25'`,
    );
    expect(line).toMatchObject({ qty_received: 8, qty_short: 2 });
    const receipt = await db.one("SELECT sum(qty_change)::int AS n FROM stock_movements m JOIN products p ON p.org_id = m.org_id AND p.id = m.product_id WHERE p.sku = 'RICE-BAS-25' AND m.reference = $1", [line.po_number]);
    expect(receipt.n).toBe(8);
  });

  it("the waiting tea order is just above the limit, so a manager can't approve it alone", async () => {
    const row = await db.one(
      `SELECT sum(l.qty_ordered * l.unit_cost_paisa)::bigint AS total, cs.approval_limit_paisa AS lim FROM purchase_orders po
       JOIN purchase_order_lines l ON l.org_id = po.org_id AND l.po_id = po.id JOIN company_settings cs ON cs.org_id = po.org_id
       WHERE po.status = 'submitted' GROUP BY cs.approval_limit_paisa`,
    );
    expect(row).toEqual({ total: "15340000", lim: "15000000" }); // Rs 153,400 against Rs 150,000
  });

  it("the shelf count found 3 kg of loose sugar missing", async () => {
    const line = await db.one("SELECT expected - counted AS missing FROM stock_count_lines l JOIN products p ON p.org_id = l.org_id AND p.id = l.product_id WHERE p.sku = 'SUGAR-KG'");
    expect(line.missing).toBe(3);
  });
});

describe("Karachi Kiryana (demo), the other company", () => {
  it("sees only its own 15 products, even where the sku is the same as Noor's", async () => {
    await db.setCompany(KARACHI);
    expect((await db.one("SELECT count(*)::int AS n FROM products")).n).toBe(15);
    const sugar = await db.sql("SELECT name FROM products WHERE sku = 'SUGAR-50'");
    expect(sugar).toEqual([{ name: "Cheeni 50 kg bori" }]);
    expect(await db.sql("SELECT * FROM products WHERE sku = 'RICE-BAS-25'")).toEqual([]);
  });

  it("has its own PO-0001, and no sign of Noor's orders or suppliers", async () => {
    await db.setCompany(KARACHI);
    const orders = await db.sql("SELECT po_number, status FROM purchase_orders ORDER BY po_number");
    expect(orders).toEqual([{ po_number: "PO-0001", status: "submitted" }, { po_number: "PO-0002", status: "draft" }]);
    for (const table of ["suppliers", "reminders", "stock_movements", "stock_on_hand"]) {
      const rows = await db.sql(`SELECT row_to_json(t)::text AS j FROM ${table} t`);
      for (const r of rows) expect(String(r.j), table).not.toMatch(/Al-Madina|Punjab Oil|seed-test-noor/);
    }
  });
});

describe("the seed itself", () => {
  it("refuses to load a company that already has products", async () => {
    await db.asOwner();
    await expect(seedCompany(run, NOOR, NOOR_TRADERS)).rejects.toThrow(/already has products/);
  });

  it("gives the same numbers every time it runs", async () => {
    await db.asOwner();
    await seedCompany(run, "seed-test-again", NOOR_TRADERS);
    const totals = async (org: string) =>
      db.sql("SELECT p.sku, s.on_hand FROM products p JOIN stock_on_hand s ON s.org_id = p.org_id AND s.product_id = p.id WHERE p.org_id = $1 ORDER BY p.sku", [org]);
    expect(await totals("seed-test-again")).toEqual(await totals(NOOR));
  });
});
