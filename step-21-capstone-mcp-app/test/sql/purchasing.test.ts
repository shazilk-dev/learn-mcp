// Purchase orders, deliveries, reminders and money, as the Worker's role:
// the rules the database keeps even if a tool (or the Phase 5 Workflow) has a bug.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { connect, requireMigrations } from "./db";
import { buildCompany, type CompanyIds } from "./fixtures";

const db = connect();
const ORG = "po-test-shop";
let c: CompanyIds;

beforeAll(async () => {
  await db.client.connect();
  await requireMigrations(db.sql, "0006_audit_log.sql");
});
afterAll(() => db.client.end());
beforeEach(async () => {
  await db.client.query("BEGIN");
  c = await buildCompany(db.sql, ORG, "Test"); // PO-0001 submitted, PO-0002 draft
  await db.asConnector();
  await db.setCompany(ORG);
});
afterEach(() => db.client.query("ROLLBACK"));

const newDraft = (number: string, supplierId = c.supplierId) =>
  db.sql("INSERT INTO purchase_orders (org_id, po_number, supplier_id, created_by) VALUES ($1, $2, $3, 'u') RETURNING id", [ORG, number, supplierId]);

describe("drafts", () => {
  it("one open draft per supplier: a second one is refused", async () => {
    const error = await db.refused("INSERT INTO purchase_orders (org_id, po_number, supplier_id, created_by) VALUES ($1, 'PO-0003', $2, 'u')", [ORG, c.supplierId]);
    expect(error).toMatchObject({ code: "23505", constraint: "one_open_draft_per_supplier" });
  });

  it("once the draft is submitted, a new draft for that supplier may start", async () => {
    await db.sql("UPDATE purchase_orders SET status = 'submitted', submitted_by = 'u', submitted_at = now() WHERE id = $1", [c.draftPoId]);
    expect(await newDraft("PO-0003")).toHaveLength(1);
  });

  it("order numbers are unique per company and look like PO-0001", async () => {
    expect((await db.refused("INSERT INTO purchase_orders (org_id, po_number, supplier_id, created_by) VALUES ($1, 'PO-0001', $2, 'u')", [ORG, c.supplierId])).code).toBe("23505");
    expect((await db.refused("INSERT INTO purchase_orders (org_id, po_number, supplier_id, created_by) VALUES ($1, 'po-7', $2, 'u')", [ORG, c.supplierId])).code).toBe("23514");
  });

  it("the counter hands out the next number and moves on", async () => {
    const first = await db.one("UPDATE order_counters SET next_no = next_no + 1 WHERE org_id = $1 RETURNING next_no - 1 AS taken", [ORG]);
    const second = await db.one("UPDATE order_counters SET next_no = next_no + 1 WHERE org_id = $1 RETURNING next_no - 1 AS taken", [ORG]);
    expect([first.taken, second.taken]).toEqual([3, 4]);
  });
});

describe("lines change only while the order is a draft", () => {
  it("a draft's lines can be added, changed and removed", async () => {
    await db.sql("UPDATE purchase_order_lines SET qty_ordered = 7 WHERE po_id = $1", [c.draftPoId]);
    expect(await db.changed("DELETE FROM purchase_order_lines WHERE po_id = $1", [c.draftPoId])).toBe(1);
  });

  it("a submitted order's lines can't be added, changed or removed", async () => {
    const otherProduct = await db.one("INSERT INTO products (org_id, sku, name, category, unit) VALUES ($1, 'TEA-1', 'Tea', 'Tea', 'piece') RETURNING id", [ORG]);
    for (const [text, params] of [
      ["INSERT INTO purchase_order_lines (org_id, po_id, product_id, qty_ordered, unit_cost_paisa) VALUES ($1, $2, $3, 1, 100)", [ORG, c.submittedPoId, otherProduct.id]],
      ["UPDATE purchase_order_lines SET qty_ordered = 99 WHERE po_id = $1", [c.submittedPoId]],
      ["DELETE FROM purchase_order_lines WHERE po_id = $1", [c.submittedPoId]],
    ] as const) {
      expect((await db.refused(text, [...params])).constraint, text).toBe("lines_change_only_in_draft");
    }
  });

  it("a line can't be moved from a draft onto a submitted order", async () => {
    const error = await db.refused("UPDATE purchase_order_lines SET po_id = $1 WHERE po_id = $2", [c.submittedPoId, c.draftPoId]);
    expect(error.constraint).toBe("lines_change_only_in_draft");
  });
});

describe("the order's life follows the allowed path", () => {
  const setStatus = (id: number, sets: string) => `UPDATE purchase_orders SET ${sets} WHERE org_id = '${ORG}' AND id = ${id}`;

  it("a draft can't jump straight to approved", async () => {
    const error = await db.refused(setStatus(c.draftPoId, "status = 'approved', approved_by = 'm', approved_at = now()"));
    expect(error.constraint).toBe("purchase_order_status_flow");
  });

  it("approval needs an approver, and rejection needs a reason", async () => {
    expect((await db.refused(setStatus(c.submittedPoId, "status = 'approved'"))).constraint).toBe("approved_has_approver");
    expect((await db.refused(setStatus(c.submittedPoId, "status = 'rejected', rejected_by = 'm', rejected_at = now()"))).constraint).toBe("rejected_has_reason");
    expect((await db.refused(setStatus(c.submittedPoId, "status = 'approved', approved_by = 'm'"))).constraint).toBe("who_and_when_together");
  });

  it("submitted -> approved -> partially received -> received works", async () => {
    await db.sql(setStatus(c.submittedPoId, "status = 'approved', approved_by = 'm', approved_at = now(), expected_on = current_date + 2"));
    await db.sql(setStatus(c.submittedPoId, "status = 'partially_received'"));
    await db.sql(setStatus(c.submittedPoId, "status = 'received'"));
    expect((await db.one("SELECT status FROM purchase_orders WHERE id = $1", [c.submittedPoId])).status).toBe("received");
  });

  it("finished orders stay finished", async () => {
    await db.sql(setStatus(c.submittedPoId, "status = 'rejected', rejected_by = 'm', rejected_at = now(), reject_reason = 'Too expensive'"));
    for (const next of ["draft", "submitted", "approved", "cancelled"]) {
      expect((await db.refused(setStatus(c.submittedPoId, `status = '${next}'`))).constraint, next).toMatch(/purchase_order_status_flow|_has_/);
    }
  });

  it("staying in the same status is allowed (the Workflow records its id), but the number and supplier never change", async () => {
    await db.sql(setStatus(c.submittedPoId, `workflow_instance_id = 'org-${ORG}-po-${c.submittedPoId}'`));
    expect((await db.refused(setStatus(c.submittedPoId, "po_number = 'PO-0099'"))).constraint).toBe("purchase_order_status_flow");
  });

  it("a Workflow id must be one Cloudflare accepts (no colons)", async () => {
    expect((await db.refused(setStatus(c.submittedPoId, "workflow_instance_id = 'org:a:po:1'"))).code).toBe("23514");
  });

  it("an order is never deleted by the app; it is cancelled", async () => {
    expect((await db.refused("DELETE FROM purchase_orders")).code).toBe("42501");
    await db.sql(setStatus(c.submittedPoId, "status = 'cancelled', cancelled_by = 'm', cancelled_at = now(), cancel_reason = 'Supplier has no stock'"));
  });
});

describe("reminders", () => {
  const remind = (kind: string) =>
    `INSERT INTO reminders (org_id, po_id, kind, due_at) VALUES ('${ORG}', ${c.submittedPoId}, '${kind}', now())
     ON CONFLICT (org_id, po_id, kind) WHERE resolved_at IS NULL DO NOTHING`;

  it("at most one OPEN reminder of a kind per order, so a retried Workflow step doesn't double it", async () => {
    // The fixture already has an open approval_pending reminder.
    expect(await db.changed(remind("approval_pending"))).toBe(0);
    await db.sql("UPDATE reminders SET resolved_at = now(), resolved_by = 'm' WHERE po_id = $1 AND kind = 'approval_pending'", [c.submittedPoId]);
    expect(await db.changed(remind("approval_pending"))).toBe(1);
    expect(await db.changed(remind("delivery_due"))).toBe(1);
  });

  it("unknown kinds are refused", async () => {
    expect((await db.refused("INSERT INTO reminders (org_id, po_id, kind, due_at) VALUES ($1, $2, 'call_mom', now())", [ORG, c.submittedPoId])).code).toBe("23514");
  });
});

describe("suppliers, deliveries and money", () => {
  it("WhatsApp numbers must be +92 and ten digits, nothing else", async () => {
    for (const bad of ["03001234567", "+92 300 1234567", "+9230012345678", "+44300123456", "+92300123456a"]) {
      const error = await db.refused("INSERT INTO suppliers (org_id, name, whatsapp) VALUES ($1, $2, $3)", [ORG, `S ${bad}`, bad]);
      expect(error.code, bad).toBe("23514");
    }
    await db.sql("INSERT INTO suppliers (org_id, name, whatsapp) VALUES ($1, 'Good', '+923001234567')", [ORG]);
  });

  it("supplier names are unique per company, ignoring capitals", async () => {
    expect((await db.refused("INSERT INTO suppliers (org_id, name, whatsapp) VALUES ($1, 'test traders', '+923001234567')", [ORG])).code).toBe("23505");
  });

  it("a delivery line must say something", async () => {
    const error = await db.refused("INSERT INTO delivery_lines (org_id, delivery_id, product_id) VALUES ($1, $2, $3)", [ORG, c.deliveryId, c.productId]);
    expect(error.constraint).toBe("line_says_something");
  });

  it("money is whole paisa: large totals add up exactly", async () => {
    await db.sql("UPDATE purchase_order_lines SET qty_ordered = 3, unit_cost_paisa = 33333333333 WHERE po_id = $1", [c.draftPoId]);
    const row = await db.one("SELECT sum(qty_ordered * unit_cost_paisa) AS total FROM purchase_order_lines WHERE po_id = $1", [c.draftPoId]);
    // pg returns bigint sums as text, so JavaScript never rounds them.
    expect(row.total).toBe("99999999999");
    expect(BigInt(row.total as string)).toBe(99_999_999_999n);
  });

  it("only one preferred supplier per product", async () => {
    const other = await db.one("INSERT INTO suppliers (org_id, name, whatsapp) VALUES ($1, 'Second', '+923001234567') RETURNING id", [ORG]);
    const error = await db.refused("INSERT INTO supplier_products (org_id, supplier_id, product_id, unit_cost_paisa, preferred) VALUES ($1, $2, $3, 100, true)", [ORG, other.id, c.productId]);
    expect(error).toMatchObject({ code: "23505", constraint: "one_preferred_supplier" });
  });
});
