import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import { NonRetryableError } from "cloudflare:workflows";
import type { Query } from "./db";
import { viaHyperdrive, type MakeDatabases } from "./databases";
import {
  DB_STEP,
  DUE_NOTE,
  LATE_NOTE,
  ORDER_CHANGED,
  REASONS,
  TIMERS,
  approvalNote,
  clockState,
  openReminder,
  orderClockParams,
  type ClockOutcome,
  type ClockState,
  type OrderClockParams,
} from "./order-clock";
import { routeFor } from "./router";
import { logLine, tenantLabel, withSpan } from "./observe";

// ---------------------------------------------------------------------------
// ONE PURCHASE ORDER'S CLOCK, AS A DURABLE WORKFLOW (step 13).
//
// A Workflow run is a list of named steps. When a step finishes, Cloudflare
// saves its result; after a crash or a deploy the run starts this function
// again from the top, and every finished step hands back its saved result at
// once instead of running again. So (Cloudflare's "Rules of Workflows"):
//   1. Anything that touches the database happens INSIDE a step.do.
//   2. Every step gives the same result when it runs twice: reads only read,
//      and a reminder is "open or refresh" (order-clock.ts), never a second row.
//
//   check the order (the envelope, the run id)
//     -> wait for a decision: 24 h, reminder; 24 h, reminder; 24 h, reminder;
//        then 27 days quietly           (an event from a tool wakes it early)
//     -> rejected or cancelled: stop.   approved: go on
//     -> sleep until the expected day, 10:00 -> "delivery due" reminder
//     -> wait 2 days -> "delivery late" reminder -> keep watching about 2 weeks
//     -> received in full or cancelled: stop
//
// Every decision comes from the order row as it is NOW, read in a step. The
// clock never approves, rejects or receives anything: people do that in their
// own requests (order-clock.ts explains why).
// ---------------------------------------------------------------------------

// Where the run gets its database. Production: Hyperdrive. The Worker tests
// swap in the recording fake, because the test runtime has no real Postgres.
// This is the ONLY thing a test may change here.
export const orderWorkflowDeps: { makeDatabases: MakeDatabases } = { makeDatabases: viaHyperdrive };

const OPEN_AFTER_APPROVAL = ["approved", "partially_received"];

export class PurchaseOrderWorkflow extends WorkflowEntrypoint<Env, OrderClockParams> {
  async run(event: Readonly<WorkflowEvent<OrderClockParams>>, step: WorkflowStep): Promise<ClockOutcome> {
    // Params are outside input: the wrong shape fails at once and is never retried.
    const parsed = orderClockParams.safeParse(event.payload);
    if (!parsed.success) throw new NonRetryableError("The order clock was started with invalid parameters.");
    const { envelope, poId, poNumber, trace } = parsed.data;
    const { orgId, userId, requestId } = envelope;
    const env = this.env;
    const log = (outcome: string) => logLine("workflow_stage", { tenant: tenantLabel(orgId), requestId, workflow: "order-clock", po: poNumber, outcome });

    // Work as THIS company only: the router's database refuses any other
    // company, and row-level security hides other companies' rows. Looked up
    // again in every step (a step may run on another machine after a crash).
    const asCompany = <T>(work: (query: Query) => Promise<T>): Promise<T> =>
      withSpan("workflow.order_clock", { po: poNumber, requestId, tenant: tenantLabel(orgId) }, () => routeFor(orgId, orderWorkflowDeps.makeDatabases(env)).db.forTenant(orgId, work), trace);
    // Where the order is now (no rows kept in the saved result beyond these few fields).
    const now = (name: string) => step.do(name, DB_STEP, () => asCompany((query) => clockState(query, orgId, poId)));
    const remind = (name: string, kind: "approval_pending" | "delivery_due" | "delivery_overdue", note: string) =>
      step.do(name, DB_STEP, () => asCompany((query) => openReminder(query, orgId, poId, kind, note, requestId)));
    // Wait for a tool's "look again" event, or the time to run out. Either way
    // the caller reads the order next. waitForEvent THROWS on timeout.
    const wake = async (name: string, timeout: WorkflowSleepDuration): Promise<"event" | "timeout"> => {
      try {
        await step.waitForEvent(name, { type: ORDER_CHANGED, timeout });
        return "event";
      } catch {
        return "timeout";
      }
    };

    // 1. The envelope, checked against the database: this company has this
    //    order, the person in the envelope submitted it, and THIS run is the
    //    one recorded on it. A run started with someone else's details (or a
    //    leftover run of a cancelled order) does nothing.
    const first = await now("check the order");
    if (!first || first.submittedBy !== userId || first.runId !== event.instanceId || first.status === "draft") {
      log("unknown_order");
      return { status: "unknown_order", reason: REASONS.unknown };
    }

    // 2. Waiting for a manager or the owner to decide.
    let state: ClockState = first;
    for (let round = 1; state.status === "submitted" && round <= TIMERS.approvalReminders + 1; round++) {
      const last = round > TIMERS.approvalReminders;
      const woke = await wake(`wait for a decision ${round}`, last ? TIMERS.approvalLastWait : TIMERS.approvalWindow);
      state = (await now(`read the order after wait ${round}`)) ?? state;
      if (state.status === "submitted" && woke === "timeout" && !last) await remind(`approval reminder ${round}`, "approval_pending", approvalNote(round));
    }
    if (state.status === "submitted") {
      log("stopped_no_decision");
      return { status: "stopped_waiting", po: poNumber, reason: REASONS.noDecision };
    }
    if (state.status === "rejected" || state.status === "cancelled") {
      log(state.status);
      return { status: state.status, po: poNumber };
    }

    // 3. Approved: sleep until the expected day. sleepUntil throws for a time
    //    already past (an order approved late), so only sleep for a future one.
    //    "Is it in the future" is decided in a step, so a replay after the
    //    sleep makes the same choice instead of reading the clock again.
    const dueAt = state.dueAt;
    const sleepNeeded = await step.do("is the due day ahead", async () => !!dueAt && new Date(dueAt).getTime() > Date.now());
    if (sleepNeeded && dueAt) await step.sleepUntil("sleep until the delivery is due", new Date(dueAt));
    state = (await now("read the order on the due day")) ?? state;
    if (OPEN_AFTER_APPROVAL.includes(state.status)) await remind("delivery due reminder", "delivery_due", DUE_NOTE);

    // 4. Watch for the delivery. Late = 2 days after the due day.
    for (let window = 0; OPEN_AFTER_APPROVAL.includes(state.status) && window <= TIMERS.deliveryWindows; window++) {
      const woke = await wake(`wait for the delivery ${window}`, window === 0 ? TIMERS.lateAfter : TIMERS.deliveryWindow);
      state = (await now(`read the order after delivery wait ${window}`)) ?? state;
      if (OPEN_AFTER_APPROVAL.includes(state.status) && woke === "timeout") await remind(`late reminder ${window}`, "delivery_overdue", LATE_NOTE);
    }
    if (OPEN_AFTER_APPROVAL.includes(state.status)) {
      log("stopped_no_delivery");
      return { status: "stopped_waiting", po: poNumber, reason: REASONS.noDelivery };
    }
    log(state.status === "cancelled" ? "cancelled" : "received");
    return { status: state.status === "cancelled" ? "cancelled" : "approved_and_received", po: poNumber };
  }
}
