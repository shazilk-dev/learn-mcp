// PHASE 5 against a real Postgres, as the Worker's role: the order clock's
// reads and reminders (src/order-clock.ts), the run id kept on the order, and
// the two resources' queries (src/catalog.ts). The Workflow itself runs in the
// Workers runtime (test/workflow.test.ts) with the recording fake; this file
// proves its SQL, including that one company can't reach another's.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { catalogSheet, supplierList, supplierSheet } from "../../src/catalog";
import { ToolProblem, type Query } from "../../src/db";
import { approvalNote, clockState, openReminder } from "../../src/order-clock";
import { addToOrder, approveOrder, cancelOrder, orderRun, submitOrder, whatsPending } from "../../src/purchasing";
import { poRunId } from "../../src/tenant";
import { connect, requireMigrations } from "./db";
import { buildKarachi, buildNoor, KARACHI, NOOR, person, savepointDb, type Shop } from "./shop";

const db = connect();
const shopDb = savepointDb(db.client);
let shop: Shop;

const staff = person(NOOR, "member");
const manager = person(NOOR, "admin");
const karachi = person(KARACHI, "owner");
const TZ = "Asia/Karachi";
const LIMIT_RS = 150_000;

const as = <T>(who: { orgId: string }, work: (query: Query) => Promise<T>) => shopDb.forTenant(who.orgId, work);
// Read as the table owner, so nothing hides behind row-level security.
async function ownerRows(text: string, params: unknown[]) {
  await db.asOwner();
  const rows = await db.sql(text, params);
  await db.asConnector();
  return rows;
}

// A submitted order of Noor's: rice from Al-Madina (lead time 2 days).
async function submitted() {
  await as(staff, (q) => addToOrder(q, staff, [{ sku: "RICE-25", qty: 2 }], "Al-Madina Traders"));
  await as(staff, (q) => submitOrder(q, staff, "PO-0001"));
  return as(staff, (q) => orderRun(q, staff, "PO-0001"));
}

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

describe("the run id on the order", () => {
  it("submit_order records the order's run id, named after the company and the order row (no colons)", async () => {
    const run = await submitted();
    expect(run.runId).toBe(poRunId(NOOR, run.poId));
    expect(run.runId).toMatch(/^org-tools-test-noor-po-[0-9]+$/);
    expect(run.poNumber).toBe("PO-0001");
  });

  it("refuses to build a run id from a company id with characters a run id can't hold", () => {
    expect(() => poRunId("org:with:colons", 1)).toThrow();
    expect(() => poRunId(NOOR, 0)).toThrow();
  });

  it("another company asking for the same order number gets its OWN order, never Noor's run", async () => {
    const noor = await submitted();
    const theirs = await as(karachi, (q) => orderRun(q, karachi, "PO-0001"));
    expect(theirs.poId).not.toBe(noor.poId);
    expect(theirs.runId).toBeNull(); // Karachi's PO-0001 is a draft, never submitted
    await expect(as(karachi, (q) => orderRun(q, karachi, "PO-0099"))).rejects.toBeInstanceOf(ToolProblem);
  });
});

describe("what the clock reads", () => {
  it("reads the status, who submitted it and the run id; after approval, when the delivery is due (10:00 in the shop's time zone)", async () => {
    const run = await submitted();
    expect(await as(staff, (q) => clockState(q, NOOR, run.poId))).toEqual({ status: "submitted", submittedBy: staff.userId, runId: run.runId, dueAt: null });
    const approved = await as(manager, (q) => approveOrder(q, manager, "PO-0001", LIMIT_RS, TZ));
    const state = await as(staff, (q) => clockState(q, NOOR, run.poId));
    expect(state?.status).toBe("approved");
    // Karachi is UTC+5: 10:00 there is 05:00 UTC on the expected day.
    expect(state?.dueAt).toBe(`${approved.expected_on}T05:00:00Z`);
  });

  it("another company reading Noor's order id gets nothing", async () => {
    const run = await submitted();
    expect(await as(karachi, (q) => clockState(q, KARACHI, run.poId))).toBeNull();
    // And asking with Noor's company id inside Karachi's transaction finds nothing either (row-level security).
    expect(await as(karachi, (q) => clockState(q, NOOR, run.poId))).toBeNull();
  });
});

describe("the clock's reminders", () => {
  it("opens one reminder per kind and refreshes it on a retry or the next round, written as the service identity", async () => {
    const run = await submitted();
    await as(staff, (q) => openReminder(q, NOOR, run.poId, "approval_pending", approvalNote(1), "req-clock"));
    await as(staff, (q) => openReminder(q, NOOR, run.poId, "approval_pending", approvalNote(1), "req-clock")); // a retried step
    await as(staff, (q) => openReminder(q, NOOR, run.poId, "approval_pending", approvalNote(2), "req-clock"));
    const open = await ownerRows("SELECT kind, note FROM reminders WHERE org_id = $1 AND po_id = $2 AND resolved_at IS NULL", [NOOR, run.poId]);
    expect(open).toEqual([{ kind: "approval_pending", note: approvalNote(2) }]);
    const audit = await ownerRows("SELECT actor_kind, actor, action, outcome FROM audit_log WHERE org_id = $1 AND request_id = 'req-clock'", [NOOR]);
    expect(audit).toHaveLength(3);
    expect(audit[0]).toEqual({ actor_kind: "service", actor: "service:order-reminders", action: "reminder.approval_pending", outcome: "ok" });
  });

  it("approving resolves the approval reminder; cancelling resolves the delivery ones and keeps a shortage claim", async () => {
    const run = await submitted();
    await as(staff, (q) => openReminder(q, NOOR, run.poId, "approval_pending", approvalNote(1), "req-clock"));
    await as(manager, (q) => approveOrder(q, manager, "PO-0001", LIMIT_RS, TZ));
    await as(staff, (q) => openReminder(q, NOOR, run.poId, "delivery_due", "due", "req-clock"));
    await as(staff, (q) => openReminder(q, NOOR, run.poId, "delivery_overdue", "late", "req-clock"));
    await as(manager, (q) => cancelOrder(q, manager, "PO-0001", "supplier closed"));
    const open = await ownerRows("SELECT kind FROM reminders WHERE org_id = $1 AND po_id = $2 AND resolved_at IS NULL", [NOOR, run.poId]);
    expect(open).toEqual([]);
  });

  it("a late reminder shows the order as late on whats_pending only by its date, not by the reminder (the reminder is a record)", async () => {
    const run = await submitted();
    await as(manager, (q) => approveOrder(q, manager, "PO-0001", LIMIT_RS, TZ));
    await as(staff, (q) => openReminder(q, NOOR, run.poId, "delivery_overdue", "late", "req-clock"));
    const pending = await as(staff, (q) => whatsPending(q, staff, TZ));
    // Expected in 2 days: neither due nor late yet.
    expect(pending.deliveries_late).toEqual([]);
  });

  it("another company can't put a reminder on Noor's order", async () => {
    const run = await submitted();
    await expect(as(karachi, (q) => openReminder(q, KARACHI, run.poId, "approval_pending", "x", "req-evil"))).rejects.toThrow();
    await expect(as(karachi, (q) => openReminder(q, NOOR, run.poId, "approval_pending", "x", "req-evil"))).rejects.toThrow();
    expect(await ownerRows("SELECT count(*)::int AS n FROM reminders WHERE po_id = $1", [run.poId])).toEqual([{ n: 0 }]);
  });
});

describe("the resources' data", () => {
  it("lists only the company's own suppliers, and one supplier's sheet has its terms and products", async () => {
    const list = await as(staff, (q) => supplierList(q, staff));
    expect(list.map((s) => s.name)).toEqual(["Al-Madina Traders", "Karachi Oil Co", "Tea House"]);
    const madina = await as(staff, (q) => supplierSheet(q, staff, shop.suppliers.madina));
    expect(madina).toMatchObject({ name: "Al-Madina Traders", lead_time_days: 2, return_window_days: 7, return_terms: "Short or damaged goods: claim within 7 days with photos." });
    expect(madina!.products.map((p) => [p.sku, p.unit_cost_rs, p.preferred])).toEqual([
      // By product name: Basmati Rice, Cooking Oil, Sugar.
      ["RICE-25", 9500, true],
      ["OIL-5L", 2700, false],
      ["SUGAR-KG", 150, true],
    ]);
  });

  it("another company reading Noor's supplier id gets nothing, and its list and catalog hold none of Noor's rows", async () => {
    expect(await as(karachi, (q) => supplierSheet(q, karachi, shop.suppliers.madina))).toBeNull();
    expect((await as(karachi, (q) => supplierList(q, karachi))).map((s) => s.name)).toEqual(["Karachi Wholesale"]);
    expect(await as(karachi, (q) => catalogSheet(q, karachi))).toEqual([{ sku: "RICE-25", name: "Karachi Rice 25 kg", category: "Rice", unit: "bag", reorder_point: 0, supplier: "Karachi Wholesale" }]);
  });

  it("the catalog lists every active product with its preferred supplier, and none without one gets a made-up supplier", async () => {
    const catalog = await as(staff, (q) => catalogSheet(q, staff));
    expect(catalog.map((p) => [p.sku, p.supplier ?? null])).toEqual([
      ["NEW-ITEM", null],
      ["OIL-5L", "Karachi Oil Co"],
      ["RICE-25", "Al-Madina Traders"],
      ["SUGAR-KG", "Al-Madina Traders"],
      ["TEA-950", "Tea House"],
    ]);
  });
});
