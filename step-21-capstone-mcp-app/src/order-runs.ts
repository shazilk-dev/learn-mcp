import { ORDER_CHANGED, type OrderChanged, type OrderClockParams } from "./order-clock";
import { currentTrace, errorType, logLine, tenantLabel } from "./observe";
import { tenantEnvelope, type TenantContext } from "./tenant";

// ---------------------------------------------------------------------------
// How the order tools reach an order's clock (order-workflow.ts), AFTER their
// own transaction has committed:
//   submit_order                      -> start the run
//   approve, reject, record_delivery  -> "look again" event (wakes it early)
//   cancel_order                      -> stop the run
//
// All of it is best effort, on purpose. The order row is the truth and the
// person's action is already saved; the clock only adds reminders. So a
// failure here is logged (company, request, error type; never details) and
// the tool still answers. whats_pending reads the orders directly, so the shop
// still sees what is waiting, due or late even without a clock.
// ---------------------------------------------------------------------------

// The part of the Workflow binding the tools use (tests pass a recording one).
export interface OrderRuns {
  create(options: { id: string; params: OrderClockParams }): Promise<unknown>;
  get(id: string): Promise<{ sendEvent(event: { type: string; payload: OrderChanged }): Promise<void>; terminate(): Promise<void> }>;
}

export interface OrderClock {
  start(order: { poId: number; poNumber: string; runId: string | null }): Promise<void>;
  changed(runId: string | null, change: OrderChanged["change"]): Promise<void>;
  stop(runId: string | null): Promise<void>;
}

export function orderClock(runs: OrderRuns, who: TenantContext): OrderClock {
  const problem = (what: string, error: unknown) =>
    logLine("problem", { problem: what, tenant: tenantLabel(who.orgId), requestId: who.requestId, errorType: errorType(error) });

  return {
    async start({ poId, poNumber, runId }) {
      if (!runId) return;
      const trace = currentTrace();
      try {
        // The envelope: company, user, request (never a role). The run checks
        // all three against the order row before it does anything.
        await runs.create({ id: runId, params: { envelope: tenantEnvelope(who), poId, poNumber, ...(trace ? { trace } : {}) } });
      } catch (error) {
        problem("order_clock_start_failed", error);
      }
    },
    async changed(runId, change) {
      if (!runId) return;
      try {
        await (await runs.get(runId)).sendEvent({ type: ORDER_CHANGED, payload: { change, requestId: who.requestId } });
      } catch (error) {
        // A run that already finished (its reminders ran out) can't take events: nothing to do.
        problem("order_clock_event_failed", error);
      }
    },
    async stop(runId) {
      if (!runId) return;
      try {
        await (await runs.get(runId)).terminate();
      } catch (error) {
        problem("order_clock_stop_failed", error);
      }
    },
  };
}
