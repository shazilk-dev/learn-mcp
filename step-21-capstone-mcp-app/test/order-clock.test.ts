// PHASE 5 in the Workers runtime: the purchase-order clock (a real Cloudflare
// Workflow, src/order-workflow.ts) and how the order tools start, wake and
// stop it (src/order-runs.ts).
//
// The clock runs for real here; only its database is a fake that keeps ONE
// order's state, which each test changes the way a person's tool call would.
// The test controls time with introspection: forceEventTimeout makes a wait
// run out at once. The SQL itself is proved on real Postgres (test/sql/clock.test.ts).
import { env, exports } from "cloudflare:workers";
import { introspectWorkflow } from "cloudflare:test";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { viaHyperdrive } from "../src/databases";
import { approvalNote, DUE_NOTE, LATE_NOTE, ORDER_CHANGED, REASONS, type OrderClockParams } from "../src/order-clock";
import { orderClock, type OrderRuns } from "../src/order-runs";
import { orderWorkflowDeps } from "../src/order-workflow";
import { poRunId } from "../src/tenant";
import { fake, fakeDatabases } from "./fake-db";
import { useFakeShop } from "./fake-shop";
import { connect, mcp, post, signUp, tool, type Connection, type Person } from "../tests/tenancy/people";

// Test-only binding (vitest.config.ts) that introspectWorkflow() accepts.
const introspectable = (env as unknown as { ORDERS_INTROSPECT: Workflow }).ORDERS_INTROSPECT;
const runs = exports.PurchaseOrderWorkflow as unknown as OrderRuns & Workflow;

const ORG = "org-noor";
const STAFF = "user-staff";
const PO_ID = 41;
const RUN = poRunId(ORG, PO_ID);

// The one order the fake database knows, as the clock reads it.
let order: { org: string; status: string; submittedBy: string | null; runId: string | null; dueAt: string | null };
const reminders = () =>
  fake.calls.filter((c) => /INSERT INTO reminders/.test(c.text)).map((c) => ({ org: c.params[0], po: c.params[1], kind: c.params[2], note: c.params[3] }));
const serviceAudit = () => fake.calls.filter((c) => /INSERT INTO audit_log/.test(c.text));
const params = (over: Partial<OrderClockParams["envelope"]> = {}): OrderClockParams => ({
  envelope: { orgId: ORG, userId: STAFF, requestId: "req-submit", ...over },
  poId: PO_ID,
  poNumber: "PO-0041",
});
// A tool's "look again", the way order-runs.ts sends it.
const changed = async (change: "approved" | "rejected" | "delivery" | "cancelled") =>
  (await runs.get(RUN)).sendEvent({ type: ORDER_CHANGED, payload: { change, requestId: `req-${change}` } });

function fakeOrderDb() {
  fake.respond = (text, p) => {
    const sql = text.replace(/\s+/g, " ");
    // clockState: answers only for the order's own company and row id (row-level security).
    if (/FROM purchase_orders po LEFT JOIN company_settings/.test(sql)) {
      return p[0] === order.org && p[1] === PO_ID ? [{ status: order.status, submitted_by: order.submittedBy, workflow_instance_id: order.runId, due_at: order.dueAt }] : [];
    }
    return [];
  };
}

beforeEach(() => {
  fake.reset();
  order = { org: ORG, status: "submitted", submittedBy: STAFF, runId: RUN, dueAt: null };
  fakeOrderDb();
  orderWorkflowDeps.makeDatabases = () => fakeDatabases;
});
afterEach(() => {
  orderWorkflowDeps.makeDatabases = viaHyperdrive;
});

describe("the clock checks its envelope against the order first", () => {
  it("does nothing for a run whose person did not submit the order (a forged envelope)", async () => {
    await using engine = await introspectWorkflow(introspectable);
    await runs.create({ id: RUN, params: params({ userId: "someone-else" }) });
    const [run] = await engine.get();
    await run!.waitForStatus("complete");
    expect(await run!.getOutput()).toEqual({ status: "unknown_order", reason: REASONS.unknown });
    expect(reminders()).toEqual([]);
  });

  it("does nothing for another company's envelope, or for a run that is not the one recorded on the order", async () => {
    await using engine = await introspectWorkflow(introspectable);
    await runs.create({ id: poRunId("org-other", PO_ID), params: params({ orgId: "org-other" }) });
    order.runId = "org-org-noor-po-41-old";
    await runs.create({ id: RUN, params: params() });
    const all = await engine.get();
    expect(all).toHaveLength(2);
    for (const run of all) {
      await run.waitForStatus("complete");
      expect(await run.getOutput()).toEqual({ status: "unknown_order", reason: REASONS.unknown });
    }
    // The other company's run read as ITS company, never as Noor.
    const companies = new Set(fake.calls.filter((c) => c.text.includes("set_config(")).map((c) => c.params[0]));
    expect([...companies].sort()).toEqual(["org-noor", "org-other"]);
    expect(reminders()).toEqual([]);
  });

  it("refuses invalid parameters at once, without retrying", async () => {
    await using engine = await introspectWorkflow(introspectable);
    await runs.create({ id: RUN, params: { ...params(), poNumber: "DROP TABLE" } as OrderClockParams });
    const [run] = await engine.get();
    await run!.waitForStatus("errored");
    expect(fake.calls).toEqual([]);
  });
});

describe("one order, start to finish", () => {
  it("reminds about the approval each day, then the delivery due and late, and ends when the goods are in", async () => {
    await using engine = await introspectWorkflow(introspectable);
    await engine.modifyAll(async (m) => {
      await m.forceEventTimeout({ name: "wait for a decision 1" });
      await m.forceEventTimeout({ name: "wait for a decision 2" });
      await m.forceEventTimeout({ name: "wait for the delivery 0" });
    });
    await runs.create({ id: RUN, params: params() });
    const [run] = await engine.get();

    await run!.waitForStepResult({ name: "approval reminder 2" });
    expect(reminders()).toEqual([
      { org: ORG, po: PO_ID, kind: "approval_pending", note: approvalNote(1) },
      { org: ORG, po: PO_ID, kind: "approval_pending", note: approvalNote(2) },
    ]);
    // Written as the clock's service identity, never as a person.
    expect(serviceAudit().every((c) => c.params.includes("service:order-reminders") && c.params.includes("service"))).toBe(true);

    // A manager approves (in their own request); the tool wakes the clock.
    // The due day is already past, so there is no sleep.
    order.status = "approved";
    order.dueAt = "2026-01-01T05:00:00Z";
    await changed("approved");
    await run!.waitForStepResult({ name: "late reminder 0" });
    expect(reminders().slice(2).map((r) => [r.kind, r.note])).toEqual([
      ["delivery_due", DUE_NOTE],
      ["delivery_overdue", LATE_NOTE],
    ]);

    order.status = "received";
    await changed("delivery");
    await run!.waitForStatus("complete");
    expect(await run!.getOutput()).toEqual({ status: "approved_and_received", po: "PO-0041" });
    expect(reminders()).toHaveLength(4);
  });

  it("a part delivery keeps the clock watching; only the rest arriving ends it", async () => {
    await using engine = await introspectWorkflow(introspectable);
    order.status = "approved";
    order.dueAt = "2026-01-01T05:00:00Z";
    await runs.create({ id: RUN, params: params() });
    const [run] = await engine.get();
    await run!.waitForStepResult({ name: "delivery due reminder" });
    order.status = "partially_received";
    await changed("delivery");
    await run!.waitForStepResult({ name: "read the order after delivery wait 0" });
    order.status = "received";
    await changed("delivery");
    await run!.waitForStatus("complete");
    expect(await run!.getOutput()).toEqual({ status: "approved_and_received", po: "PO-0041" });
    // Woken by deliveries, never by a timeout: no late reminder.
    expect(reminders().map((r) => r.kind)).toEqual(["delivery_due"]);
  });

  it("sleeps until the due day when it is still ahead", async () => {
    await using engine = await introspectWorkflow(introspectable);
    await engine.modifyAll(async (m) => {
      await m.disableSleeps();
    });
    order.status = "approved";
    order.dueAt = new Date(Date.now() + 3 * 86_400_000).toISOString();
    await runs.create({ id: RUN, params: params() });
    const [run] = await engine.get();
    expect(await run!.waitForStepResult({ name: "is the due day ahead" })).toBe(true);
    await run!.waitForStepResult({ name: "delivery due reminder" });
    order.status = "cancelled";
    await changed("cancelled");
    await run!.waitForStatus("complete");
    expect(await run!.getOutput()).toEqual({ status: "cancelled", po: "PO-0041" });
  });

  it("ends at once when the order is rejected, with no reminder", async () => {
    await using engine = await introspectWorkflow(introspectable);
    await runs.create({ id: RUN, params: params() });
    const [run] = await engine.get();
    await run!.waitForStepResult({ name: "check the order" });
    order.status = "rejected";
    await changed("rejected");
    await run!.waitForStatus("complete");
    expect(await run!.getOutput()).toEqual({ status: "rejected", po: "PO-0041" });
    expect(reminders()).toEqual([]);
  });

  it("trusts the order row, not the event: an 'approved' event for an order still waiting changes nothing", async () => {
    await using engine = await introspectWorkflow(introspectable);
    await engine.modifyAll(async (m) => {
      await m.forceEventTimeout({ name: "wait for a decision 2" });
    });
    await runs.create({ id: RUN, params: params() });
    const [run] = await engine.get();
    await run!.waitForStepResult({ name: "check the order" });
    // Someone sends "approved", but nobody approved: the row still says submitted.
    await changed("approved");
    expect(await run!.waitForStepResult({ name: "read the order after wait 1" })).toMatchObject({ status: "submitted" });
    // It keeps waiting; the next day's reminder is reminder 2 (woken early, no reminder for day 1).
    await run!.waitForStepResult({ name: "approval reminder 2" });
    expect(reminders().map((r) => r.note)).toEqual([approvalNote(2)]);
    order.status = "cancelled";
    await changed("cancelled");
    await run!.waitForStatus("complete");
    expect(await run!.getOutput()).toEqual({ status: "cancelled", po: "PO-0041" });
  });

  it("stops after a month with no decision, leaving the reminder open", async () => {
    await using engine = await introspectWorkflow(introspectable);
    await engine.modifyAll(async (m) => {
      for (const n of [1, 2, 3, 4]) await m.forceEventTimeout({ name: `wait for a decision ${n}` });
    });
    await runs.create({ id: RUN, params: params() });
    const [run] = await engine.get();
    await run!.waitForStatus("complete");
    expect(await run!.getOutput()).toEqual({ status: "stopped_waiting", po: "PO-0041", reason: REASONS.noDecision });
    expect(reminders().map((r) => r.note)).toEqual([approvalNote(1), approvalNote(2), approvalNote(3)]);
  });

  it("retries a step when Neon fails once, and still writes one reminder", async () => {
    await using engine = await introspectWorkflow(introspectable);
    await engine.modifyAll(async (m) => {
      await m.disableRetryDelays();
      await m.forceEventTimeout({ name: "wait for a decision 1" });
      await m.mockStepError({ name: "approval reminder 1" }, new Error("Neon timeout"), 1);
    });
    await runs.create({ id: RUN, params: params() });
    const [run] = await engine.get();
    await run!.waitForStepResult({ name: "approval reminder 1" });
    expect(reminders().map((r) => r.note)).toEqual([approvalNote(1)]);
    order.status = "cancelled";
    await changed("cancelled");
    await run!.waitForStatus("complete");
  });
});

// ---------------------------------------------------------------------------
// The tools' side, through the whole Worker with real sign-in: what each tool
// asks of the clock (recorded by the stand-in in test/fake-db.ts).
describe("the order tools drive the clock", () => {
  let owner: Person;
  let c: Connection;
  beforeAll(async () => {
    owner = await signUp("clock.owner@example.com", "Noor");
    c = await connect(owner);
  });

  it("submit_order starts the order's run with the tenant envelope (company, user, request; no role)", async () => {
    useFakeShop({ status: "draft" });
    const res = await tool(c.token, "submit_order", { po_number: "PO-0007" });
    expect(res.isError, res.content[0]?.text).toBeFalsy();
    expect(fake.runs).toHaveLength(1);
    const [start] = fake.runs as [{ op: string; id: string; params: OrderClockParams }];
    expect(start.op).toBe("create");
    expect(start.id).toBe(`org-${owner.ownOrg}-po-7`);
    expect(Object.keys(start.params.envelope).sort()).toEqual(["orgId", "requestId", "userId"]);
    expect(start.params).toMatchObject({ envelope: { orgId: owner.ownOrg, userId: owner.userId }, poId: 7, poNumber: "PO-0007" });
    // The run id the order row records is the one the run is started with.
    expect(fake.toolQueries().find((q) => /SET status = 'submitted'/.test(q.text))?.params).toContain(start.id);
  });

  it("approve, reject and record_delivery wake the run; cancel_order stops it", async () => {
    useFakeShop({ status: "submitted" });
    expect((await tool(c.token, "approve_order", { po_number: "PO-0007" })).isError).toBeFalsy();
    expect((await tool(c.token, "reject_order", { po_number: "PO-0007", reason: "wrong supplier" })).isError).toBeFalsy();
    useFakeShop({ status: "approved" });
    expect((await tool(c.token, "record_delivery", { po_number: "PO-0007", lines: [{ sku: "OIL-5L", received: 10 }] })).isError).toBeFalsy();
    expect((await tool(c.token, "cancel_order", { po_number: "PO-0007", reason: "supplier closed" })).isError).toBeFalsy();
    const run = `org-${owner.ownOrg}-po-7`;
    expect(fake.runs.map((r) => [r.op, r.id, (r.payload as { change?: string } | undefined)?.change])).toEqual([
      ["event", run, "approved"],
      ["event", run, "rejected"],
      ["event", run, "delivery"],
      ["terminate", run, undefined],
    ]);
  });

  it("a demoted manager's approval is refused before anything is saved, and the clock is not woken", async () => {
    useFakeShop({ status: "submitted" });
    const manager = await signUp("clock.manager@example.com", "Manager");
    const invited = await tool(c.token, "invite_member", { email: "clock.manager@example.com", role: "admin" });
    const accepted = await post("/api/auth/organization/accept-invitation", { invitationId: new URL(invited.structuredContent.link).searchParams.get("id") }, manager.cookie);
    expect(accepted.status).toBe(200);
    const m = await connect(manager, owner.ownOrg);
    await env.AUTH_DB.prepare("UPDATE member SET role = 'member' WHERE userId = ? AND organizationId = ?").bind(manager.userId, owner.ownOrg).run();
    fake.reset();
    useFakeShop({ status: "submitted" });
    const res = await tool(m.token, "approve_order", { po_number: "PO-0007" });
    expect(res.isError).toBe(true);
    expect(fake.runs).toEqual([]);
    expect(fake.toolQueries().filter((q) => /^\s*(INSERT|UPDATE)/.test(q.text))).toEqual([]);
  });

  it("a removed person can't reach the tools at all, so they can't approve or wake a clock", async () => {
    const gone = await signUp("clock.gone@example.com", "Gone");
    const invited = await tool(c.token, "invite_member", { email: "clock.gone@example.com", role: "admin" });
    await post("/api/auth/organization/accept-invitation", { invitationId: new URL(invited.structuredContent.link).searchParams.get("id") }, gone.cookie);
    const g = await connect(gone, owner.ownOrg);
    await env.AUTH_DB.prepare("DELETE FROM member WHERE userId = ? AND organizationId = ?").bind(gone.userId, owner.ownOrg).run();
    fake.reset();
    useFakeShop({ status: "submitted" });
    const res = await mcp(g.token, "tools/call", { name: "approve_order", arguments: { po_number: "PO-0007" } }, "approve_order");
    expect(res.status).toBe(401);
    expect(fake.runs).toEqual([]);
    expect(fake.calls).toEqual([]);
  });
});

describe("the clock is best effort", () => {
  it("a run that can't start, wake or stop is logged in one short line (no details), and nothing is thrown at the tool", async () => {
    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((line: unknown) => void lines.push(String(line)));
    const broken: OrderRuns = {
      create: async () => {
        throw new Error("secret detail from the engine");
      },
      get: async () => {
        throw new Error("secret detail from the engine");
      },
    };
    const clock = orderClock(broken, { orgId: ORG, userId: STAFF, role: "member", tier: "shared", requestId: "req-x" });
    await clock.start({ poId: PO_ID, poNumber: "PO-0041", runId: RUN });
    await clock.changed(RUN, "approved");
    await clock.stop(RUN);
    // An order with no run (never submitted) asks nothing of the engine.
    await clock.stop(null);
    vi.restoreAllMocks();
    const problems = lines.map((l) => JSON.parse(l) as { problem?: string; requestId?: string });
    expect(problems.map((l) => l.problem)).toEqual(["order_clock_start_failed", "order_clock_event_failed", "order_clock_stop_failed"]);
    expect(problems.every((l) => l.requestId === "req-x")).toBe(true);
    expect(lines.join("\n")).not.toContain("secret detail");
  });
});
