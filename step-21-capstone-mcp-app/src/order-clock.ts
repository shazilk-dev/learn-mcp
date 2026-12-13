import { z } from "zod";
import type { Query } from "./db";
import { SERVICE, writeAudit } from "./audit";
import { traceCarrier } from "./observe";
import type { OrderStatus } from "./purchasing";

// ---------------------------------------------------------------------------
// THE PURCHASE-ORDER CLOCK: the rules and SQL of the Workflow in
// order-workflow.ts, with no runtime imports, so the tools, the Workflow and
// the SQL tests (test/sql/) all use the same code.
//
// What the clock is for (PLAN.md 2.6): each order has its own timers, and each
// waits on people. While an order waits for approval, a reminder every 24
// hours (3 times). Once approved, a "delivery due" reminder on the expected
// day, and "delivery late" 2 days after. Shortage claims are opened by
// record_delivery itself (purchasing.ts), with the supplier's return deadline.
//
// What the clock does NOT do: act for a person. Approving, rejecting,
// cancelling and receiving are people's actions; they happen in that person's
// own request, with their role read fresh from the database (guard.ts). The
// clock only READS where the order is now and writes REMINDERS, as the service
// identity SERVICE.orderReminders, and the audit log says so (AGENTS.md,
// "Authority at run time"; book lesson 20.14).
//
// The database is the truth. An event from a tool only wakes the run early;
// the run then reads the order's real status and decides from that. So a lost
// event, a repeated one or a forged one can't make the clock do the wrong thing.
// ---------------------------------------------------------------------------

// What submit_order passes in: the tenant envelope (company, user, request;
// never a role) and which order. The run's id is the order's run id
// (poRunId in tenant.ts), which the order row also stores.
export const orderClockParams = z.object({
  envelope: z.object({ orgId: z.string().min(1).max(64), userId: z.string().min(1).max(64), requestId: z.string().min(1).max(64) }),
  poId: z.number().int().positive(),
  poNumber: z.string().regex(/^PO-[0-9]{4,9}$/),
  // Step 17: the trace of the tool call that started this run.
  trace: traceCarrier.optional(),
});
export type OrderClockParams = z.infer<typeof orderClockParams>;

// The one event a tool sends: "this order changed, look again". It carries no
// decision (the run reads the order itself), only words for the log.
export const ORDER_CHANGED = "order_changed";
export const orderChanged = z.object({ change: z.enum(["approved", "rejected", "delivery", "cancelled"]), requestId: z.string().min(1).max(64) });
export type OrderChanged = z.infer<typeof orderChanged>;

// The timers. While waiting the run is asleep: no CPU, no cost, survives deploys.
export const TIMERS = {
  // Reminder after each 24 hours with no decision, at most 3 times.
  approvalWindow: "24 hours",
  approvalReminders: 3,
  // After the third reminder, keep waiting quietly for 4 more weeks (the
  // reminder stays open on whats_pending). Then the clock stops; a later
  // approval still works, it just has no delivery reminders.
  approvalLastWait: "27 days",
  // "Late" = 2 days past the expected date (the same rule as whats_pending).
  lateAfter: "2 days",
  // Then keep watching for the delivery in 2-day windows, about 2 more weeks.
  deliveryWindow: "2 days",
  deliveryWindows: 7,
} as const;

// Reading and writing Neon: a sleeping database or a network blip is retried 3
// times, waiting 10 s, 20 s, 40 s. One try may take at most a minute.
export const DB_STEP = { retries: { limit: 3, delay: "10 seconds", backoff: "exponential" }, timeout: "1 minute" } as const;

export type ClockOutcome =
  | { status: "approved_and_received" | "rejected" | "cancelled"; po: string }
  | { status: "stopped_waiting"; po: string; reason: string }
  | { status: "unknown_order"; reason: string };

export const REASONS = {
  unknown: "This run has no matching submitted order for its company, person and run id, so it did nothing.",
  noDecision: "Nobody approved or rejected this order within 30 days, so its reminders stopped. The approval reminder stays open.",
  noDelivery: "The delivery did not arrive in the 2 weeks after it was late, so the clock stopped. The late reminder stays open.",
};

// ---- Reading where the order is now -----------------------------------------

export interface ClockState {
  status: OrderStatus;
  submittedBy: string | null;
  runId: string | null;
  // When the delivery is due: 10:00 on the expected day, in the shop's time zone (ISO).
  dueAt: string | null;
}

// One order, read as THIS company (row-level security also hides others).
// null = no such order in this company.
export async function clockState(query: Query, orgId: string, poId: number): Promise<ClockState | null> {
  const [r] = await query(
    `SELECT po.status, po.submitted_by, po.workflow_instance_id,
            to_char(((po.expected_on::timestamp + interval '10 hours') AT TIME ZONE coalesce(cs.time_zone, 'Asia/Karachi')) AT TIME ZONE 'UTC',
                    'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS due_at
     FROM purchase_orders po
     LEFT JOIN company_settings cs ON cs.org_id = po.org_id
     WHERE po.org_id = $1 AND po.id = $2`,
    [orgId, poId],
  );
  if (!r) return null;
  return {
    status: String(r.status) as OrderStatus,
    submittedBy: r.submitted_by ? String(r.submitted_by) : null,
    runId: r.workflow_instance_id ? String(r.workflow_instance_id) : null,
    dueAt: r.due_at ? String(r.due_at) : null,
  };
}

// ---- Writing a reminder -------------------------------------------------------

export type ReminderKind = "approval_pending" | "delivery_due" | "delivery_overdue";

// Opens a reminder, or refreshes the one already open (at most one open per
// kind per order: migration 0005's unique index). Safe to run twice: a retried
// step leaves one reminder with the same note. Written as the clock's service
// identity, with an audit row in the same transaction.
export async function openReminder(query: Query, orgId: string, poId: number, kind: ReminderKind, note: string, requestId: string): Promise<void> {
  await query(
    `INSERT INTO reminders (org_id, po_id, kind, due_at, note)
     VALUES ($1, $2, $3, now(), $4)
     ON CONFLICT (org_id, po_id, kind) WHERE resolved_at IS NULL
     DO UPDATE SET note = EXCLUDED.note`,
    [orgId, poId, kind, note.slice(0, 300)],
  );
  await writeAudit(query, { orgId, actorKind: "service", actor: SERVICE.orderReminders, action: `reminder.${kind}`, outcome: "ok", requestId, ms: 0 });
}

// The reminder's words, as staff will read them on whats_pending.
export const approvalNote = (round: number) =>
  `Waiting for approval for ${round} day${round === 1 ? "" : "s"} (reminder ${round} of ${TIMERS.approvalReminders}).`;
export const DUE_NOTE = "Delivery is due today. Check with the supplier if it has not come.";
export const LATE_NOTE = "Delivery is 2 days late. Call the supplier on WhatsApp.";
