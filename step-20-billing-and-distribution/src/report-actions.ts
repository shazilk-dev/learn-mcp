import { ToolProblem, type Db } from "./db";
import { APPROVAL_EVENT, CONFIRM_EVENT, REASONS, type ApprovalPayload, type ConfirmPayload, type ReportParams } from "./report-rules";
import { FINISHED, STOP_SQL, findReport, startReport, type Period, type ReportRow } from "./reports";
import { tenantEnvelope, type TenantContext } from "./tenant";
import { currentTrace, errorType, logLine, tenantLabel, withSpan } from "./observe";

// ---------------------------------------------------------------------------
// What can be DONE to a report, shared by the two faces of the same job:
//   - the plain tools (report-tools.ts), for clients without the Tasks extension
//   - the MCP task methods (tasks.ts): tasks/get, tasks/update, tasks/cancel
// Both faces call these functions, so the rules (who may do what, and in which
// order things happen) are written once.
// ---------------------------------------------------------------------------

// The part of the Workflow binding we need (exports.SalesReportWorkflow in
// production). The real binding fits this shape; the Worker tests pass a
// recording one.
export interface ReportRuns {
  create(options: { id: string; params: ReportParams }): Promise<unknown>;
  get(id: string): Promise<{
    status(): Promise<{ status: string }>;
    sendEvent(event: { type: string; payload: ApprovalPayload | ConfirmPayload }): Promise<void>;
    terminate(): Promise<void>;
  }>;
}

export const NOT_STARTED =
  "The report could not be started: the background job service did not accept it. Nothing will run from this attempt. Please try again in a minute.";

// Records the report in Neon, then starts its Workflow run with the SAME id.
// The row is committed BEFORE the run starts, so the run always finds it. The
// run's params carry the tenant envelope (company, user, request), never a role.
// The same period already open is returned instead of a second run.
// Step 20: one of the plan's monthly reports, taken for a report id and given
// back if no new run starts.
export interface ReportAllowance {
  take(reportId: string): Promise<{ allowed: boolean; used: number }>;
  release(reportId: string): Promise<void>;
  refusal(used: number): Promise<string>;
}

export async function beginReport(db: Db, who: TenantContext, runs: ReportRuns, period: Period, allowance: ReportAllowance) {
  if (who.role !== "admin") throw new ToolProblem("Only a company admin can start a sales report. Nothing was started. Ask an admin to do it.");
  const reportId = crypto.randomUUID();
  // Taken FIRST, so two calls at once can't both use the last report.
  const taken = await allowance.take(reportId);
  if (!taken.allowed) throw new ToolProblem(await allowance.refusal(taken.used));
  const started = await db.forTenant(who.orgId, (query) => startReport(query, who.orgId, who.userId, reportId, period)).catch(async (error) => {
    await allowance.release(reportId);
    throw error;
  });
  if (started.alreadyStarted) await allowance.release(reportId); // nothing new: nothing used
  if (!started.alreadyStarted) {
    try {
      await withSpan("workflow.create", { reportId: started.reportId, requestId: who.requestId }, async () => {
        const trace = currentTrace();
        await runs.create({ id: started.reportId, params: { envelope: tenantEnvelope(who), reportId: started.reportId, fromMonth: period.fromMonth, months: period.months, ...(trace ? { trace } : {}) } });
      });
    } catch {
      await db.forTenant(who.orgId, (query) => query(STOP_SQL, [who.orgId, started.reportId, "failed", NOT_STARTED, "failed"]));
      await allowance.release(reportId);
      throw new ToolProblem(NOT_STARTED);
    }
  }
  return started;
}

// Neon is the record. If the row still says "in progress" but the run itself
// crashed so badly that it could not even record the failure, Cloudflare
// knows: ask it. (It keeps finished runs for 3 days on the free plan, so a
// missing run is not treated as an error.)
export async function withLiveStatus(row: ReportRow, runs: ReportRuns): Promise<ReportRow> {
  if (FINISHED.includes(row.status)) return row;
  const live = await runs
    .get(row.report_id)
    .then((run) => run.status())
    .catch(() => null);
  if (live && (live.status === "errored" || live.status === "terminated")) {
    return { ...row, status: "failed", stop_reason: REASONS.failed(row.current_step) };
  }
  return row;
}

// A TASK is personal: only the person who started it, or an admin of the same
// company, may read it, answer it or cancel it. For anyone else it does not
// exist, exactly like an id from another company (row-level security already
// hides those) or an id that was never used. So a guessed id reveals nothing.
export const mayManage = (row: ReportRow, who: TenantContext) => row.requested_by === who.userId || who.role === "admin";

export async function findManagedReport(db: Db, who: TenantContext, reportId: string): Promise<ReportRow | null> {
  // Only ids we could have issued: anything else is "unknown" without a query.
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(reportId)) return null;
  const row = await db.forTenant(who.orgId, (query) => findReport(query, who.orgId, reportId));
  return row && mayManage(row, who) ? row : null;
}

// Cancel = record it in Neon FIRST, then stop the Workflow run.
// Why that order: every step of the run only moves a row FROM an open status,
// so once the row says "cancelled" no step can publish it, even if stopping
// the run fails or a step was already running. Terminating then stops the run
// from using any more time.
export async function cancelReport(db: Db, who: TenantContext, runs: ReportRuns, row: ReportRow, reason?: string): Promise<"cancelled" | "already_finished"> {
  if (!mayManage(row, who)) throw new ToolProblem("Only the person who started this report, or a company admin, can cancel it.");
  const why = reason ?? REASONS.cancelledByUser(row.requested_by === who.userId ? "starter" : "admin");
  const changed = await db.forTenant(who.orgId, (query) => query(STOP_SQL, [who.orgId, row.report_id, "cancelled", why, "cancelled"]));
  if (changed.length === 0) return "already_finished";
  try {
    await withSpan("workflow.terminate", { reportId: row.report_id, requestId: who.requestId }, async () => (await runs.get(row.report_id)).terminate());
  } catch (error) {
    // Already ended, or the service is unreachable: the row is cancelled
    // either way, so the run can no longer change it.
    logLine("problem", { problem: "workflow_terminate_failed", tenant: tenantLabel(who.orgId), requestId: who.requestId, reportId: row.report_id, errorType: errorType(error) });
  }
  return "cancelled";
}

// The answer to "run this long report?" Only the person who started it may
// answer. The VERIFIED caller's id goes into the event; the run checks it
// again, and checks that this person is still in the company, when it arrives.
export async function answerSizeQuestion(who: TenantContext, runs: ReportRuns, row: ReportRow, accept: boolean): Promise<void> {
  if (row.status !== "awaiting_confirmation") throw new ToolProblem(`This report is not waiting for a size confirmation (it is ${row.status}).`);
  if (row.requested_by !== who.userId) throw new ToolProblem("Only the person who started this report can confirm its size.");
  await withSpan("workflow.send_event", { reportId: row.report_id, requestId: who.requestId }, async () =>
    (await runs.get(row.report_id)).sendEvent({ type: CONFIRM_EVENT, payload: { userId: who.userId, requestId: who.requestId, accept } }),
  );
}

// The approval of a saved report. The approver is the VERIFIED caller, never
// an id from the arguments; the run re-checks their role right before publishing.
export async function sendApproval(who: TenantContext, runs: ReportRuns, row: ReportRow): Promise<void> {
  if (who.role !== "admin") throw new ToolProblem("Only a company admin can approve a report. Nothing was published. Ask an admin to approve it.");
  if (row.status === "running" || row.status === "awaiting_confirmation")
    throw new ToolProblem(`This report is not ready yet (now: ${row.current_step}). Check it again in about 10 seconds.`);
  if (row.status !== "awaiting_approval") throw new ToolProblem(`This report is already ${row.status}; there is nothing to approve.`);
  await withSpan("workflow.send_event", { reportId: row.report_id, requestId: who.requestId }, async () =>
    (await runs.get(row.report_id)).sendEvent({ type: APPROVAL_EVENT, payload: { approverId: who.userId, requestId: who.requestId } }),
  );
}
