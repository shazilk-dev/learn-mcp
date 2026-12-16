// THE INVENTORY TOOLS' RULES, against a real Postgres, as the Worker's role.
//
// The Worker tests (test/*.test.ts) prove the tools' contract with a recording
// fake database. Only a real database can prove the SQL: all or nothing, stock
// never below zero, the approval limit, the short-delivery claim, and that a
// company can reach nothing of another's. Every function called here is the
// one the tools call, through the real forTenant (src/db.ts).
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import pg from "pg";
import { applyPriceList, checkPriceList, looksLikeFormula, saveProduct, saveSupplier, supplierTerms } from "../../src/catalog";
import { tenantDb, ToolProblem, type Query } from "../../src/db";
import { dashboard, suggestedQty, suggestReorder } from "../../src/insights";
import {
  addToOrder,
  approveOrder,
  cancelOrder,
  checkApproval,
  getOrder,
  listOrders,
  recordDelivery,
  rejectOrder,
  submitOrder,
  updateOrderLine,
  whatsPending,
} from "../../src/purchasing";
import { findProducts, previewCount, productDetail, recordCount, recordStockOut, stockRows, todayIn } from "../../src/stock";
import { connect, databaseUrl, removeCompanies, requireMigrations, uniqueCompany } from "./db";
import { buildKarachi, buildNoor, KARACHI, NOOR, person, savepointDb, type Shop } from "./shop";

const db = connect();
const shopDb = savepointDb(db.client);
let shop: Shop;

const staff = person(NOOR, "member");
const manager = person(NOOR, "admin");
const owner = person(NOOR, "owner");
const karachi = person(KARACHI, "owner");
const TZ = "Asia/Karachi";
const LIMIT_RS = 150_000;

// Runs one "tool call" for this person, like the Worker does.
const as = <T>(who: { orgId: string }, work: (query: Query) => Promise<T>) => shopDb.forTenant(who.orgId, work);
// The error a ToolProblem carries (what the model would read).
async function problem(work: Promise<unknown>): Promise<string> {
  try {
    await work;
  } catch (error) {
    if (error instanceof ToolProblem) return error.message;
    throw error;
  }
  throw new Error("expected a ToolProblem");
}
// Counted as the owner, so nothing hides behind row-level security.
async function countAsOwner(table: string, org: string): Promise<number> {
  await db.asOwner();
  const n = Number((await db.one(`SELECT count(*)::int AS n FROM ${table} WHERE org_id = $1`, [org])).n);
  await db.asConnector();
  return n;
}
const onHand = async (sku: string) => (await as(staff, (q) => stockRows(q, staff, 3))).find((r) => r.sku === sku)?.onHand;

beforeAll(async () => {
  await db.client.connect();
  await requireMigrations(db.sql, "0006_audit_log.sql");
});
afterAll(() => db.client.end());

beforeEach(async () => {
  await db.client.query("BEGIN");
  shop = await buildNoor(db.sql);
  await buildKarachi(db.sql);
  await db.asConnector();
});
afterEach(() => db.client.query("ROLLBACK"));

// ---------------------------------------------------------------------------
describe("stock levels", () => {
  it("gives every product the status the rule says: low, out, slow or ok", async () => {
    const rows = await as(staff, (q) => stockRows(q, staff, 3));
    const status = Object.fromEntries(rows.map((r) => [r.sku, r.status]));
    expect(status).toEqual({ "RICE-25": "low", "OIL-5L": "low", "TEA-950": "slow", "SUGAR-KG": "ok", "NEW-ITEM": "out" });
    const oil = rows.find((r) => r.sku === "OIL-5L")!;
    expect(oil).toMatchObject({ onHand: 18, sold28d: 56, avgDailySales: 2, daysOfCover: 9, supplier: "Karachi Oil Co", leadTimeDays: 3, packSize: 4, unitCostRs: 2600 });
    expect(rows.find((r) => r.sku === "NEW-ITEM")!.daysOfCover).toBeUndefined();
  });

  it("finds products by part of the name or sku, and a search for % looks for the character, not 'everything'", async () => {
    expect((await as(staff, (q) => findProducts(q, staff, { text: "rice", includeInactive: false, limit: 10, offset: 0 }))).products.map((p) => p.sku)).toEqual(["RICE-25"]);
    expect((await as(staff, (q) => findProducts(q, staff, { text: "%", includeInactive: false, limit: 10, offset: 0 }))).total).toBe(0);
    expect((await as(staff, (q) => findProducts(q, staff, { category: "oil", includeInactive: false, limit: 10, offset: 0 }))).products.map((p) => p.sku)).toEqual(["OIL-5L"]);
  });

  it("shows one product with every supplier's price (preferred first) and its last movements", async () => {
    const d = await as(staff, (q) => productDetail(q, staff, "oil-5l", 3));
    expect(d.suppliers.map((s) => [s.supplier, s.unit_cost_rs, s.preferred])).toEqual([["Karachi Oil Co", 2600, true], ["Al-Madina Traders", 2700, false]]);
    expect(d.recent_movements).toHaveLength(10);
    expect(d.recent_movements[0]!.kind).toBe("sale");
  });
});

// ---------------------------------------------------------------------------
describe("record_stock_out: many sales in one message, all or nothing, never below zero", () => {
  it("saves every line in one go, with the closing-day reference", async () => {
    const today = todayIn(TZ);
    const r = await as(staff, (q) => recordStockOut(q, staff, "sale", [{ sku: "oil-5l", qty: 3 }, { sku: "SUGAR-KG", qty: 10 }, { sku: "RICE-25", qty: 8 }], today));
    expect(r.reference).toBe(`closing-${today}`);
    expect(r.lines.map((l) => [l.sku, l.before, l.after])).toEqual([["OIL-5L", 18, 15], ["SUGAR-KG", 116, 106], ["RICE-25", 8, 0]]);
    expect(await onHand("RICE-25")).toBe(0);
  });

  it("one bad line saves NOTHING, and the error lists every bad line with the stock there is", async () => {
    const before = await countAsOwner("stock_movements", NOOR);
    const message = await problem(
      as(staff, (q) => recordStockOut(q, staff, "sale", [{ sku: "OIL-5L", qty: 2 }, { sku: "RICE-25", qty: 9 }, { sku: "NOPE-1", qty: 1 }, { sku: "SUGAR-KG", qty: 1 }, { sku: "sugar-kg", qty: 1 }], "2026-12-13")),
    );
    expect(message).toMatch(/Nothing was saved/);
    expect(message).toMatch(/RICE-25 \(Basmati Rice 25 kg\): only 8 bag in stock, can't take out 9/);
    expect(message).toMatch(/NOPE-1: no such product/);
    expect(message).toMatch(/SUGAR-KG: listed more than once/);
    expect(message).not.toMatch(/OIL-5L/); // the good line is not reported as bad
    expect(await countAsOwner("stock_movements", NOOR)).toBe(before);
  });

  it("damage and own use are recorded under their own kind", async () => {
    const r = await as(staff, (q) => recordStockOut(q, staff, "damage", [{ sku: "OIL-5L", qty: 1 }], "2026-12-13"));
    expect(r.reference).toBe("damage-2026-12-13");
    const [row] = await db.sql("SELECT kind, qty_change FROM stock_movements WHERE org_id = $1 AND reference = 'damage-2026-12-13'", [NOOR]);
    expect(row).toEqual({ kind: "damage", qty_change: -1 });
  });
});

// ---------------------------------------------------------------------------
describe("record_stock_count: register against shelf", () => {
  it("flags only large differences (at least 5 units and a fifth of the register)", async () => {
    const lines = await as(staff, (q) => previewCount(q, staff, [{ sku: "OIL-5L", counted: 16 }, { sku: "SUGAR-KG", counted: 90 }, { sku: "RICE-25", counted: 2 }]));
    expect(lines.map((l) => [l.sku, l.difference, l.large])).toEqual([["OIL-5L", -2, false], ["SUGAR-KG", -26, true], ["RICE-25", -6, true]]);
  });

  it("saves the count with the register's numbers as they were, and corrects the register to the shelf", async () => {
    const r = await as(staff, (q) => recordCount(q, staff, [{ sku: "OIL-5L", counted: 20 }, { sku: "SUGAR-KG", counted: 113 }, { sku: "TEA-950", counted: 393 }], "Monday"));
    expect(await onHand("OIL-5L")).toBe(20);
    expect(await onHand("SUGAR-KG")).toBe(113);
    const lines = await db.sql("SELECT expected, counted FROM stock_count_lines WHERE org_id = $1 AND count_id = $2 ORDER BY product_id", [NOOR, r.countId]);
    expect(lines).toEqual([{ expected: 18, counted: 20 }, { expected: 393, counted: 393 }, { expected: 116, counted: 113 }]);
    // Only the lines that differ get a correction, referenced to this count.
    const moves = await db.sql("SELECT qty_change FROM stock_movements WHERE org_id = $1 AND reference = $2 ORDER BY qty_change", [NOOR, `count-${r.countId}`]);
    expect(moves.map((m) => m.qty_change)).toEqual([-3, 2]);
  });

  it("an unknown sku saves nothing at all", async () => {
    const before = await countAsOwner("stock_counts", NOOR);
    expect(await problem(as(staff, (q) => recordCount(q, staff, [{ sku: "OIL-5L", counted: 1 }, { sku: "GHOST", counted: 1 }], "")))).toMatch(/GHOST: no such product/);
    expect(await countAsOwner("stock_counts", NOOR)).toBe(before);
    expect(await onHand("OIL-5L")).toBe(18);
  });
});

// ---------------------------------------------------------------------------
describe("purchase orders: draft, submit, approve, deliver", () => {
  it("add_to_order puts each item on its preferred supplier's draft, numbering drafts per company, and adds to an existing line", async () => {
    const first = await as(staff, (q) => addToOrder(q, staff, [{ sku: "RICE-25", qty: 10 }, { sku: "OIL-5L", qty: 24 }, { sku: "SUGAR-KG", qty: 50 }]));
    expect(first.map((o) => [o.supplier, o.po_number, o.created])).toEqual([["Al-Madina Traders", "PO-0001", true], ["Karachi Oil Co", "PO-0002", true]]);
    expect(first[0]!.total_rs).toBe(10 * 9500 + 50 * 150);
    const again = await as(staff, (q) => addToOrder(q, staff, [{ sku: "RICE-25", qty: 5 }]));
    expect(again[0]).toMatchObject({ po_number: "PO-0001", created: false });
    // The answer shows what the draft holds now, so an add on top of an add is seen at once (the 28 -> 56 case).
    expect(first[0]!.added[0]).toMatchObject({ qty: 10, on_draft: 10 });
    expect(again[0]!.added[0]).toMatchObject({ qty: 5, on_draft: 15 });
    const order = await as(staff, (q) => getOrder(q, staff, "1"));
    expect(order.lines.find((l) => l.sku === "RICE-25")!.qty_ordered).toBe(15);
  });

  it("a named supplier gets everything, at its own price", async () => {
    const [o] = await as(staff, (q) => addToOrder(q, staff, [{ sku: "OIL-5L", qty: 2 }], "al-madina"));
    expect(o).toMatchObject({ supplier: "Al-Madina Traders", added: [{ sku: "OIL-5L", qty: 2, unit_cost_rs: 2700 }] });
  });

  it("one bad item adds nothing, and every bad item is named", async () => {
    const message = await problem(as(staff, (q) => addToOrder(q, staff, [{ sku: "RICE-25", qty: 1 }, { sku: "NEW-ITEM", qty: 1 }, { sku: "NOPE", qty: 1 }])));
    expect(message).toMatch(/NEW-ITEM .*no preferred supplier/);
    expect(message).toMatch(/NOPE: no such product/);
    expect(await countAsOwner("purchase_orders", NOOR)).toBe(0);
    expect(await problem(as(staff, (q) => addToOrder(q, staff, [{ sku: "TEA-950", qty: 1 }], "Karachi Oil")))).toMatch(/Karachi Oil Co has no price/);
  });

  it("lines change only on a draft; qty 0 removes a line; an empty draft can't be submitted", async () => {
    await as(staff, (q) => addToOrder(q, staff, [{ sku: "RICE-25", qty: 10 }, { sku: "SUGAR-KG", qty: 20 }]));
    expect((await as(staff, (q) => updateOrderLine(q, staff, "PO-0001", "SUGAR-KG", 0))).lines.map((l) => l.sku)).toEqual(["RICE-25"]);
    expect((await as(staff, (q) => updateOrderLine(q, staff, "PO-0001", "RICE-25", 12))).total_rs).toBe(12 * 9500);
    expect(await problem(as(staff, (q) => updateOrderLine(q, staff, "PO-0001", "TEA-950", 1)))).toMatch(/not on PO-0001.*add_to_order/);
    await as(staff, (q) => updateOrderLine(q, staff, "PO-0001", "RICE-25", 0));
    expect(await problem(as(staff, (q) => submitOrder(q, staff, "PO-0001")))).toMatch(/no lines yet/);
    await as(staff, (q) => addToOrder(q, staff, [{ sku: "RICE-25", qty: 3 }]));
    expect((await as(staff, (q) => submitOrder(q, staff, "PO-0001"))).status).toBe("submitted");
    expect(await problem(as(staff, (q) => updateOrderLine(q, staff, "PO-0001", "RICE-25", 4)))).toMatch(/submitted, so its lines can't change/);
  });

  it("a manager approves up to the limit; above it only the owner; a draft can't be approved", async () => {
    await as(staff, (q) => addToOrder(q, staff, [{ sku: "RICE-25", qty: 10 }])); // Rs 95,000
    expect(await problem(as(manager, (q) => checkApproval(q, manager, "PO-0001", LIMIT_RS)))).toMatch(/only a submitted order can be approved \(submit it first/);
    await as(staff, (q) => submitOrder(q, staff, "PO-0001"));
    const approved = await as(manager, (q) => approveOrder(q, manager, "PO-0001", LIMIT_RS, TZ));
    expect(approved.status).toBe("approved");
    // Expected on: today in the shop's zone + the supplier's 2-day lead time.
    const expected = new Date(`${todayIn(TZ)}T00:00:00Z`);
    expected.setUTCDate(expected.getUTCDate() + 2);
    expect(approved.expected_on).toBe(expected.toISOString().slice(0, 10));

    await as(staff, (q) => addToOrder(q, staff, [{ sku: "OIL-5L", qty: 60 }])); // Rs 156,000
    await as(staff, (q) => submitOrder(q, staff, "PO-0002"));
    expect(await problem(as(manager, (q) => approveOrder(q, manager, "PO-0002", LIMIT_RS, TZ)))).toMatch(/above the shop's approval limit of Rs 150,000\. Only the owner can approve it/);
    expect((await as(owner, (q) => approveOrder(q, owner, "PO-0002", LIMIT_RS, TZ))).status).toBe("approved");
    expect(await problem(as(owner, (q) => approveOrder(q, owner, "PO-0002", LIMIT_RS, TZ)))).toMatch(/is approved; only a submitted order/);
  });

  it("an approved order carries a wa.me link with the message percent-encoded, so a product name can't change the link", async () => {
    await db.asOwner();
    await db.sql("INSERT INTO supplier_products (org_id, supplier_id, product_id, unit_cost_paisa, preferred) VALUES ($1, $2, $3, 100, true)", [NOOR, shop.suppliers.madina, shop.products["NEW-ITEM"]]);
    await db.asConnector();
    await as(staff, (q) => addToOrder(q, staff, [{ sku: "NEW-ITEM", qty: 2 }]));
    expect((await as(staff, (q) => getOrder(q, staff, "PO-0001"))).whatsapp_link).toBeUndefined(); // not before approval
    await as(staff, (q) => submitOrder(q, staff, "PO-0001"));
    const link = (await as(manager, (q) => approveOrder(q, manager, "PO-0001", LIMIT_RS, TZ))).whatsapp_link!;
    const url = new URL(link);
    expect(url.origin + url.pathname).toBe("https://wa.me/923000000001");
    expect([...url.searchParams.keys()]).toEqual(["text"]);
    expect(url.searchParams.get("text")).toContain('2 piece New Item & Co "special"');
  });

  it("reject needs a submitted order; cancel keeps the record and closes the order's reminders", async () => {
    await as(staff, (q) => addToOrder(q, staff, [{ sku: "RICE-25", qty: 1 }]));
    expect(await problem(as(manager, (q) => rejectOrder(q, manager, "PO-0001", "too early")))).toMatch(/only a submitted order can be rejected/);
    await as(staff, (q) => submitOrder(q, staff, "PO-0001"));
    expect((await as(manager, (q) => rejectOrder(q, manager, "PO-0001", "Price too high"))).timeline.at(-1)).toMatchObject({ step: "rejected", reason: "Price too high" });

    await as(staff, (q) => addToOrder(q, staff, [{ sku: "RICE-25", qty: 1 }]));
    await as(staff, (q) => submitOrder(q, staff, "PO-0002"));
    await db.sql("INSERT INTO reminders (org_id, po_id, kind, due_at) SELECT $1, id, 'approval_pending', now() FROM purchase_orders WHERE org_id = $1 AND po_number = 'PO-0002'", [NOOR]);
    expect((await as(manager, (q) => cancelOrder(q, manager, "PO-0002", "Not needed"))).status).toBe("cancelled");
    expect(await db.sql("SELECT resolved_by FROM reminders WHERE org_id = $1", [NOOR])).toEqual([{ resolved_by: manager.userId }]);
    expect(await problem(as(manager, (q) => cancelOrder(q, manager, "PO-0002")))).toMatch(/already cancelled/);
  });

  async function approvedRiceOrder(qty: number) {
    await as(staff, (q) => addToOrder(q, staff, [{ sku: "RICE-25", qty }, { sku: "SUGAR-KG", qty: 20 }]));
    await as(staff, (q) => submitOrder(q, staff, "PO-0001"));
    await as(manager, (q) => approveOrder(q, manager, "PO-0001", LIMIT_RS, TZ));
  }

  it("a short delivery puts the good units on the shelf and opens a shortage claim due when the supplier's return window closes", async () => {
    await approvedRiceOrder(10);
    const r = await as(staff, (q) => recordDelivery(q, staff, "PO-0001", [{ sku: "RICE-25", received: 8, short: 2 }, { sku: "sugar-kg", received: 19, damaged: 1 }], "DN-77", TZ));
    expect(r.order.status).toBe("received");
    expect(await onHand("RICE-25")).toBe(16);
    expect(await onHand("SUGAR-KG")).toBe(135);
    const due = new Date(`${todayIn(TZ)}T00:00:00Z`);
    due.setUTCDate(due.getUTCDate() + 7);
    expect(r.shortage_claim).toEqual({ units_short: 2, units_damaged: 1, claim_by: due.toISOString().slice(0, 10), return_terms: "Short or damaged goods: claim within 7 days with photos." });
    const pending = await as(staff, (q) => whatsPending(q, staff, TZ));
    expect(pending.shortage_claims).toEqual([expect.objectContaining({ po_number: "PO-0001", supplier: "Al-Madina Traders", what: "2 short, 1 damaged" })]);
  });

  it("part of an order arriving leaves it partly received; more than is still expected is refused, all or nothing", async () => {
    await approvedRiceOrder(10);
    expect((await as(staff, (q) => recordDelivery(q, staff, "PO-0001", [{ sku: "RICE-25", received: 6 }], "", TZ))).order.status).toBe("partially_received");
    const before = await countAsOwner("deliveries", NOOR);
    const message = await problem(as(staff, (q) => recordDelivery(q, staff, "PO-0001", [{ sku: "RICE-25", received: 5 }, { sku: "TEA-950", received: 1 }, { sku: "SUGAR-KG", received: 0 }], "", TZ)));
    expect(message).toMatch(/RICE-25 .*10 ordered, 6 already arrived, so at most 4 more/);
    expect(message).toMatch(/TEA-950: not on PO-0001/);
    expect(message).toMatch(/SUGAR-KG: give a received, damaged or short quantity above 0/);
    expect(await countAsOwner("deliveries", NOOR)).toBe(before);
    await as(staff, (q) => recordDelivery(q, staff, "PO-0001", [{ sku: "RICE-25", received: 4 }, { sku: "SUGAR-KG", received: 20 }], "", TZ));
    expect((await as(staff, (q) => getOrder(q, staff, "PO-0001"))).status).toBe("received");
  });

  it("a delivery can't be recorded before approval", async () => {
    await as(staff, (q) => addToOrder(q, staff, [{ sku: "RICE-25", qty: 1 }]));
    await as(staff, (q) => submitOrder(q, staff, "PO-0001"));
    expect(await problem(as(staff, (q) => recordDelivery(q, staff, "PO-0001", [{ sku: "RICE-25", received: 1 }], "", TZ)))).toMatch(/still needs a manager's approval/);
  });

  it("lists orders by status, and what's pending shows approvals and drafts", async () => {
    await as(staff, (q) => addToOrder(q, staff, [{ sku: "RICE-25", qty: 1 }, { sku: "OIL-5L", qty: 4 }]));
    await as(staff, (q) => submitOrder(q, staff, "PO-0002"));
    expect((await as(staff, (q) => listOrders(q, staff, { status: "open", limit: 10, offset: 0 }))).orders.map((o) => [o.po_number, o.status])).toEqual([["PO-0002", "submitted"], ["PO-0001", "draft"]]);
    expect((await as(staff, (q) => listOrders(q, staff, { status: "submitted", limit: 10, offset: 0 }))).total).toBe(1);
    const p = await as(staff, (q) => whatsPending(q, staff, TZ));
    expect(p.waiting_for_approval.map((o) => o.po_number)).toEqual(["PO-0002"]);
    expect(p.open_drafts.map((o) => o.po_number)).toEqual(["PO-0001"]);
  });
});

// ---------------------------------------------------------------------------
describe("reorder suggestions and the dashboard", () => {
  it("suggests enough for lead time + safety + two weeks, minus stock and orders, rounded up to the pack", async () => {
    const r = await as(staff, (q) => suggestReorder(q, staff, 3));
    const qty = Object.fromEntries(r.reorder.map((s) => [s.sku, s.suggested_qty]));
    // OIL: 2 a day x (3 + 3 + 14) = 40, minus 18 = 22, packs of 4 -> 24.
    // RICE: 32/28 a day x (2 + 3 + 14) = 21.7 -> 22, minus 8 = 14.
    expect(qty).toEqual({ "NEW-ITEM": 1, "OIL-5L": 24, "RICE-25": 14 });
    expect(r.slow.map((s) => s.sku)).toEqual(["TEA-950"]);
    await as(staff, (q) => addToOrder(q, staff, [{ sku: "OIL-5L", qty: 24 }]));
    const after = await as(staff, (q) => suggestReorder(q, staff, 3));
    // A draft is NOT an order: nothing is on order yet, and the wording says so.
    const inDraft = after.reorder.find((s) => s.sku === "OIL-5L");
    expect(inDraft).toMatchObject({ suggested_qty: 0, on_order: 0, in_draft: 24 });
    expect(inDraft?.why).toMatch(/NOT sent yet/);
    await as(staff, (q) => submitOrder(q, staff, "PO-0001"));
    const sent = (await as(staff, (q) => suggestReorder(q, staff, 3))).reorder.find((s) => s.sku === "OIL-5L");
    expect(sent).toMatchObject({ suggested_qty: 0, on_order: 24, in_draft: 0 });
    expect(sent?.why).toMatch(/already ordered/);
  });

  it("the quantity rule on its own", () => {
    const row = { avgDailySales: 0, sold28d: 0, leadTimeDays: 2, onHand: 0, onOrder: 0, inDraft: 0, packSize: 6, reorderPoint: 10 };
    expect(suggestedQty(row, 3)).toBe(12); // no sales: back above the reorder point, in packs
    expect(suggestedQty({ ...row, sold28d: 28, onHand: 100 }, 3)).toBe(0);
  });

  it("the dashboard adds up stock value at cost and the counts", async () => {
    const d = await as(staff, (q) => dashboard(q, staff, 3, TZ));
    // 8 x 9,500 + 18 x 2,600 + 393 x 1,200 + 116 x 150
    expect(d.stock_value_rs).toBe(8 * 9500 + 18 * 2600 + 393 * 1200 + 116 * 150);
    expect(d).toMatchObject({ products: 5, low: 2, out: 1, slow: 1, orders_waiting_approval: 0 });
    expect(d.fastest_movers.map((f) => f.sku)).toEqual(["SUGAR-KG", "OIL-5L", "RICE-25", "TEA-950"]);
  });
});

// ---------------------------------------------------------------------------
describe("the catalog: products, suppliers, price lists", () => {
  it("a new product needs name, category and unit; making a supplier preferred switches the old one off", async () => {
    expect(await problem(as(manager, (q) => saveProduct(q, manager, { sku: "GHEE-1", name: "Ghee 1 kg" })))).toMatch(/new product, so give its category, unit/);
    const made = await as(manager, (q) => saveProduct(q, manager, { sku: "ghee-1", name: "Ghee 1 kg", category: "Oil", unit: "piece", supplier: "Karachi Oil", unit_cost_rs: 650.5, preferred: true }));
    expect(made).toMatchObject({ created: true, product: { sku: "GHEE-1", reorder_point: 0 }, supplier_price: { unit_cost_rs: 650.5, preferred: true } });
    await as(manager, (q) => saveProduct(q, manager, { sku: "OIL-5L", supplier: "Al-Madina Traders", preferred: true }));
    const prefs = await db.sql("SELECT s.name FROM supplier_products sp JOIN suppliers s ON s.org_id = sp.org_id AND s.id = sp.supplier_id WHERE sp.org_id = $1 AND sp.product_id = $2 AND sp.preferred", [NOOR, shop.products["OIL-5L"]]);
    expect(prefs).toEqual([{ name: "Al-Madina Traders" }]);
    expect((await as(manager, (q) => saveProduct(q, manager, { sku: "TEA-950", active: false }))).product.active).toBe(false);
  });

  it("a new supplier needs a WhatsApp number; an existing one changes only the given fields, matched by its exact name", async () => {
    expect(await problem(as(manager, (q) => saveSupplier(q, manager, { name: "Fresh Spices" })))).toMatch(/new supplier, so give their WhatsApp/);
    expect((await as(manager, (q) => saveSupplier(q, manager, { name: "Fresh Spices", whatsapp: "+923001112233", lead_time_days: 4 }))).created).toBe(true);
    const changed = await as(manager, (q) => saveSupplier(q, manager, { name: "tea house", return_window_days: 5 }));
    expect(changed).toMatchObject({ created: false, supplier: { name: "Tea House", return_window_days: 5, lead_time_days: 5 } });
    expect((await as(staff, (q) => supplierTerms(q, staff))).map((s) => s.name)).toEqual(["Al-Madina Traders", "Fresh Spices", "Karachi Oil Co", "Tea House"]);
    expect(await problem(as(staff, (q) => supplierTerms(q, staff, "a")))).toMatch(/More than one supplier matches "a"/);
  });

  it("a price list preview reports every bad row with its row number, and changes nothing", async () => {
    const csv = ["sku,unit_cost,pack_size", "RICE-25,9600", "OIL-5L,Rs 2,550", "GHOST,10", "SUGAR-KG,=1+1", "TEA-950,abc", "RICE-25,9700", "TEA-950,1150,0"].join("\n");
    const c = await as(manager, (q) => checkPriceList(q, manager, "Al-Madina", csv));
    expect(c.ok.map((r) => [r.row, r.sku, r.newCostPaisa, r.oldCostPaisa])).toEqual([[2, "RICE-25", 960000, 950000]]);
    expect(c.rejected.map((r) => r.row)).toEqual([3, 4, 5, 6, 7, 8]);
    expect(c.rejected.find((r) => r.row === 5)!.reason).toMatch(/formula/);
    // "Rs 2,550" without quotes splits into Rs 2 and a pack of 550: caught by the price check.
    expect(c.rejected.find((r) => r.row === 3)!.reason).toMatch(/far from the current 2700/);
    // A row wider than the header is refused too.
    const wide = await as(manager, (q) => checkPriceList(q, manager, "Al-Madina", "sku,unit_cost\nRICE-25,9,600"));
    expect(wide.rejected[0]!.reason).toMatch(/more cells than the header/);
    expect(looksLikeFormula("@SUM(A1)")).toBe(true);
    expect(await countAsOwner("price_list_imports", NOOR)).toBe(0);
  });

  it("applying writes the good rows, adds a price line for a product the supplier didn't sell yet, and records the import", async () => {
    const csv = "sku,unit_cost,pack_size\nRICE-25,9600,\nTEA-950,1150,12\nGHOST,1\n";
    await as(manager, async (q) => applyPriceList(q, manager, await checkPriceList(q, manager, "Al-Madina Traders", csv)));
    const prices = await db.sql("SELECT product_id, unit_cost_paisa::int AS cost, pack_size, preferred FROM supplier_products WHERE org_id = $1 AND supplier_id = $2 ORDER BY product_id", [NOOR, shop.suppliers.madina]);
    expect(prices).toContainEqual({ product_id: String(shop.products["RICE-25"]), cost: 960000, pack_size: 1, preferred: true });
    expect(prices).toContainEqual({ product_id: String(shop.products["TEA-950"]), cost: 115000, pack_size: 12, preferred: false });
    expect(await db.sql("SELECT rows_applied, rows_rejected FROM price_list_imports WHERE org_id = $1", [NOOR])).toEqual([{ rows_applied: 2, rows_rejected: 1 }]);
  });
});

// ---------------------------------------------------------------------------
// THE CROSS-TENANT SUITE for the inventory: Karachi Kiryana uses Noor's skus,
// order numbers and supplier names. Each one is "not found" (worded exactly
// like a number that doesn't exist), and nothing of Noor's changes.
describe("cross-tenant: Karachi can't see or change anything of Noor's", () => {
  async function noorFingerprint() {
    await db.asOwner();
    const rows = await db.sql(
      `SELECT (SELECT count(*) FROM stock_movements WHERE org_id = $1)::int AS moves, (SELECT count(*) FROM purchase_orders WHERE org_id = $1)::int AS orders,
              (SELECT string_agg(status, ',' ORDER BY id) FROM purchase_orders WHERE org_id = $1) AS statuses,
              (SELECT sum(unit_cost_paisa)::text FROM supplier_products WHERE org_id = $1) AS prices, (SELECT count(*) FROM suppliers WHERE org_id = $1)::int AS suppliers,
              (SELECT count(*) FROM products WHERE org_id = $1)::int AS products`,
      [NOOR],
    );
    await db.asConnector();
    return rows[0];
  }

  it("Noor's skus, order numbers and suppliers are 'not found' for Karachi in every tool, and Noor's data is untouched", async () => {
    await as(staff, (q) => addToOrder(q, staff, [{ sku: "OIL-5L", qty: 4 }])); // Noor PO-0001 (draft)
    await as(staff, (q) => addToOrder(q, staff, [{ sku: "TEA-950", qty: 1 }])); // Noor PO-0002
    await as(staff, (q) => submitOrder(q, staff, "PO-0002"));
    const before = await noorFingerprint();

    const k = karachi;
    const today = "2026-12-13";
    expect(await problem(as(k, (q) => productDetail(q, k, "OIL-5L", 3)))).toBe("No product OIL-5L in your shop. Look it up with find_products and try again.");
    expect(await problem(as(k, (q) => productDetail(q, k, "NO-SUCH", 3)))).toBe("No product NO-SUCH in your shop. Look it up with find_products and try again.");
    expect(await problem(as(k, (q) => recordStockOut(q, k, "sale", [{ sku: "OIL-5L", qty: 1 }], today)))).toMatch(/OIL-5L: no such product/);
    expect(await problem(as(k, (q) => recordCount(q, k, [{ sku: "TEA-950", counted: 0 }], "")))).toMatch(/TEA-950: no such product/);
    expect(await problem(as(k, (q) => addToOrder(q, k, [{ sku: "OIL-5L", qty: 1 }])))).toMatch(/OIL-5L: no such product/);
    expect(await problem(as(k, (q) => addToOrder(q, k, [{ sku: "RICE-25", qty: 1 }], "Al-Madina Traders")))).toMatch(/No supplier named "Al-Madina Traders" in your shop/);
    expect(await problem(as(k, (q) => getOrder(q, k, "PO-0002")))).toBe("No purchase order PO-0002 in your shop. Look it up with list_purchase_orders and try again.");
    expect(await problem(as(k, (q) => submitOrder(q, k, "PO-0002")))).toMatch(/No purchase order PO-0002/);
    expect(await problem(as(k, (q) => approveOrder(q, k, "PO-0002", 1e9, TZ)))).toMatch(/No purchase order PO-0002/);
    expect(await problem(as(k, (q) => rejectOrder(q, k, "PO-0002", "mine now")))).toMatch(/No purchase order PO-0002/);
    expect(await problem(as(k, (q) => cancelOrder(q, k, "PO-0002")))).toMatch(/No purchase order PO-0002/);
    expect(await problem(as(k, (q) => updateOrderLine(q, k, "PO-0002", "TEA-950", 9)))).toMatch(/No purchase order PO-0002/);
    expect(await problem(as(k, (q) => recordDelivery(q, k, "PO-0002", [{ sku: "TEA-950", received: 1 }], "", TZ)))).toMatch(/No purchase order PO-0002/);
    expect(await problem(as(k, (q) => supplierTerms(q, k, "Tea House")))).toMatch(/No supplier named "Tea House"/);
    expect(await problem(as(k, (q) => checkPriceList(q, k, "Al-Madina", "sku,unit_cost\nOIL-5L,1")))).toMatch(/No supplier named/);
    // Saving under Noor's names creates Karachi's OWN rows; Noor's stay as they were.
    await as(k, (q) => saveProduct(q, k, { sku: "OIL-5L", name: "Karachi oil", category: "Oil", unit: "piece" }));
    await as(k, (q) => saveSupplier(q, k, { name: "Tea House", whatsapp: "+923009999999" }));

    // Karachi's own PO-0001 is its own; Noor's PO-0001 is untouched.
    expect((await as(k, (q) => getOrder(q, k, "PO-0001"))).supplier).toBe("Karachi Wholesale");
    // Karachi's lists hold only Karachi's things.
    expect((await as(k, (q) => stockRows(q, k, 3))).map((r) => r.name).sort()).toEqual(["Karachi Rice 25 kg", "Karachi oil"]);
    expect((await as(k, (q) => listOrders(q, k, { status: "all", limit: 50, offset: 0 }))).orders.map((o) => o.supplier)).toEqual(["Karachi Wholesale"]);
    const pending = await as(k, (q) => whatsPending(q, k, TZ));
    expect(JSON.stringify(pending)).not.toMatch(/Tea House|Karachi Oil Co|Al-Madina/);
    expect((await as(k, (q) => dashboard(q, k, 3, TZ))).products).toBe(2);

    expect(await noorFingerprint()).toEqual(before);
  });
});

// ---------------------------------------------------------------------------
// Two people adding to the same supplier's order at the same moment, on two
// real connections with real commits: they must end up in ONE draft (the
// unique index + the locked counter), never two.
describe("two people adding at once", () => {
  const org = uniqueCompany("concurrent-order");
  const clients: pg.Client[] = [];
  const realDb = () =>
    tenantDb(async () => {
      const client = new pg.Client({ connectionString: databaseUrl() });
      clients.push(client);
      await client.connect();
      await client.query("SET ROLE app_connector");
      return { conn: { query: async (text, params) => ({ rows: (await client.query(text, params)).rows }) }, release: () => client.end() };
    });

  beforeEach(async () => {
    // This group commits for real, so it runs outside the rolled-back transaction above.
    await db.client.query("ROLLBACK");
    const s = await db.one("INSERT INTO suppliers (org_id, name, whatsapp) VALUES ($1, 'Same Supplier', '+923000000003') RETURNING id", [org]);
    for (const sku of ["A-1", "B-2"]) {
      const p = await db.one("INSERT INTO products (org_id, sku, name, category, unit) VALUES ($1, $2, $2, 'X', 'piece') RETURNING id", [org, sku]);
      await db.sql("INSERT INTO supplier_products (org_id, supplier_id, product_id, unit_cost_paisa, preferred) VALUES ($1, $2, $3, 100, true)", [org, s.id, p.id]);
    }
    await db.client.query("BEGIN"); // for the outer afterEach's ROLLBACK
  });
  afterEach(async () => {
    // Outside any transaction, so the clean-up really happens (the outer
    // afterEach's ROLLBACK runs after this one).
    await db.client.query("ROLLBACK");
    await removeCompanies(db.sql, [org]);
    await db.client.query("BEGIN");
  });

  it("ends with one draft holding both items (the second caller joins the first one's draft)", async () => {
    const who = person(org, "member");
    const [a, b] = await Promise.all([
      realDb().forTenant(org, (q) => addToOrder(q, who, [{ sku: "A-1", qty: 1 }])),
      realDb().forTenant(org, (q) => addToOrder(q, who, [{ sku: "B-2", qty: 1 }])),
    ]);
    expect(a[0]!.po_number).toBe(b[0]!.po_number);
    const orders = await db.sql("SELECT po_number FROM purchase_orders WHERE org_id = $1", [org]);
    expect(orders).toHaveLength(1);
    expect(Number((await db.one("SELECT count(*)::int AS n FROM purchase_order_lines WHERE org_id = $1", [org])).n)).toBe(2);
  });
});
