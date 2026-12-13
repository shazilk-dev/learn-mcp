import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import { NonRetryableError } from "cloudflare:workflows";
import type { Query } from "./db";
import { viaHyperdrive, type MakeDatabases } from "./databases";
import {
  ASK_CONFIRMATION_SQL,
  CONFIRMED_SQL,
  PROGRESS_SQL,
  PUBLISH_SQL,
  SAVE_REPORT_SQL,
  STOP_SQL,
  buildReport,
  describePeriod,
  pageCount,
  pageRange,
  readPage,
  runOwner,
  type Period,
  type ReportPage,
  type SalesReport,
} from "./reports";
import {
  APPROVAL_EVENT,
  APPROVAL_TIMEOUT,
  CONFIRM_ABOVE_MONTHS,
  CONFIRM_EVENT,
  CONFIRM_WINDOW,
  CONFIRM_WINDOWS,
  DB_STEP,
  REASONS,
  approvalPayload,
  confirmPayload,
  reportParams,
  type ApprovalPayload,
  type ConfirmPayload,
  type ReportOutcome,
  type ReportParams,
} from "./report-rules";
import { resolveRoute } from "./router";
import { currentRole } from "./tenant";
import { neonPlans } from "./billing-store";
import type { PlanSource } from "./plans";
import type { Databases } from "./router";
import { writeAudit } from "./audit";
import { logLine, tenantLabel, withSpan } from "./observe";

// ---------------------------------------------------------------------------
// THE SALES REPORT, AS A DURABLE WORKFLOW (step 13; the size check is step 14).
//
// A Workflow run is a list of named steps. When a step finishes, Cloudflare
// SAVES its result. If the machine crashes, or we redeploy, the run starts
// this `run()` function again from the top, but every step that already
// finished is NOT run again: `step.do` hands back the saved result at once.
// So the run carries on from where it stopped instead of starting over.
//
// Two rules follow from that (Cloudflare's "Rules of Workflows"):
//   1. Anything that touches the outside world (the database) happens INSIDE a
//      step.do. Code outside steps may run again on every replay.
//   2. A step may be RETRIED (it failed, or it finished but its result was not
//      saved before a crash). So every step must give the same result when it
//      runs twice: our reads only read, and every UPDATE names the status it
//      moves FROM, so a second run finds the row already moved and changes nothing.
//
//   check the request
//     -> (more than 12 months only) wait for the starter to confirm the size,
//        re-checking every hour that they are still in the company
//     -> read the period, one page of up to 3 months per step -> build -> save
//     -> wait for approval (up to 7 days, no CPU used while waiting)
//     -> publish report (re-checks both people in the database first)
//
// Step 14: this run is also what an MCP task stands for. The task id IS this
// run's id (and the report's id), so any copy of the Worker can answer
// tasks/get from the Neon row, and tasks/cancel terminates this run.
// ---------------------------------------------------------------------------

// Where the run gets its databases. Production: Hyperdrive. The Worker tests
// swap in the recording fake (test/fake-db.ts), because the test runtime has no
// real Postgres. The removal test also shortens the confirmation window from
// one hour to one second, so it can watch the real check run after a real
// wait. These two are the ONLY things a test may change here.
export const reportWorkflowDeps: { makeDatabases: MakeDatabases; confirmWindow: WorkflowSleepDuration; plans: (databases: Databases) => PlanSource } = {
  makeDatabases: viaHyperdrive,
  // Step 20: the company\'s plan, read again before each consequential step.
  plans: (databases) => neonPlans(databases.shared),
  confirmWindow: CONFIRM_WINDOW,
};

export class SalesReportWorkflow extends WorkflowEntrypoint<Env, ReportParams> {
  async run(event: Readonly<WorkflowEvent<ReportParams>>, step: WorkflowStep): Promise<ReportOutcome> {
    // Params are checked like any outside input: a run started with the wrong
    // shape fails at once and is never retried.
    const parsed = reportParams.safeParse(event.payload);
    if (!parsed.success) throw new NonRetryableError("The report run was started with invalid parameters.");
    const { envelope, reportId } = parsed.data;
    const period: Period = { fromMonth: parsed.data.fromMonth, months: parsed.data.months };
    const pages = pageCount(period);
    const { orgId, userId, requestId } = envelope;
    const env = this.env;

    // One log line per stage: company, request and run, never rows or SQL.
    const log = (outcome: string) =>
      logLine("workflow_stage", { tenant: tenantLabel(orgId), requestId, workflow: "sales-report", reportId, outcome });

    // Runs work as THIS company, through the tenant router (shared or
    // dedicated database), in one forTenant transaction. The route is looked up
    // again in every step: a step may run on another machine after a crash, so
    // nothing may be kept in memory between steps.
    // Step 17: each step's database work is a span, linked to the trace of the
    // tool call that started the run.
    const asCompany = <T>(work: (query: Query) => Promise<T>): Promise<T> =>
      withSpan(
        "workflow.sales_report",
        { reportId, requestId, tenant: tenantLabel(orgId) },
        async () => {
          const { db } = await resolveRoute(orgId, reportWorkflowDeps.makeDatabases(env), env.SETTINGS_KV);
          return db.forTenant(orgId, work);
        },
        parsed.data.trace,
      );
    // Step 20: does the plan still include reports? Cancelled since = stop.
    const planCovers = async () => (await reportWorkflowDeps.plans(reportWorkflowDeps.makeDatabases(env)).state(orgId)).limits.reports > 0;
    // Returns nothing on purpose: a step's result is saved, and rows are not needed.
    const stop = async (query: Query, status: "refused" | "expired" | "failed" | "cancelled", reason: string): Promise<void> => {
      await query(STOP_SQL, [orgId, reportId, status, reason, status]);
      // Step 16: the audit log records that the run stopped and why in one word
      // (never the reason text), in the same transaction as the stop itself.
      await writeAudit(query, { orgId, actorKind: "user", actor: userId, action: "report.stop", outcome: status === "refused" ? "stopped_no_authority" : "refused", requestId, ms: 0 });
    };

    let stage = "checking the request";
    try {
      // 1. Is this a real run of this company, started by this person, who is
      //    STILL an admin? (They could have been demoted since the tool call.)
      const check = await step.do("check the request", DB_STEP, () =>
        asCompany(async (query): Promise<"ok" | "unknown" | "refused" | "no_plan"> => {
          const owner = await runOwner(query, orgId, reportId);
          // Another company's row is invisible here (row-level security), and an
          // envelope naming someone who did not start it is not believed.
          if (!owner || owner.requestedBy !== userId) return "unknown";
          // Already ended (a replay of this step after a crash): do nothing more.
          if (owner.status !== "running") return owner.status === "refused" ? "refused" : "unknown";
          if ((await currentRole(env.AUTH_DB, userId, orgId)) !== "admin") {
            await stop(query, "refused", REASONS.starterLost);
            return "refused";
          }
          if (!(await planCovers())) {
            await stop(query, "refused", REASONS.planLost);
            return "no_plan";
          }
          return "ok";
        }),
      );
      if (check === "unknown") {
        log("unknown_report");
        return { status: "unknown_report", reason: REASONS.unknown };
      }
      if (check === "no_plan") {
        log("refused_plan");
        return { status: "refused", reason: REASONS.planLost };
      }
      if (check === "refused") {
        log("refused_starter");
        return { status: "refused", reason: REASONS.starterLost };
      }

      // 2. Step 14: a report longer than a year reads much more data, so the
      //    person who started it confirms the size first. The task shows
      //    input_required with a form; tasks/update sends their answer here.
      if (period.months > CONFIRM_ABOVE_MONTHS) {
        stage = "waiting for the size to be confirmed";
        await step.do("ask for size confirmation", DB_STEP, () =>
          asCompany((query) =>
            query(ASK_CONFIRMATION_SQL, [orgId, reportId, `waiting for you to confirm a ${period.months}-month report (${describePeriod(period)})`]).then(() => undefined),
          ),
        );
        log("awaiting_confirmation");

        // Wait in one-hour windows. After each empty window, check (in the
        // database, now) that the starter is still a member: someone removed
        // can never answer, so their task is cancelled instead of waiting on.
        let answer: unknown = undefined;
        for (let window = 1; window <= CONFIRM_WINDOWS && answer === undefined; window++) {
          try {
            answer = (await step.waitForEvent<ConfirmPayload>(`wait for size confirmation ${window}`, { type: CONFIRM_EVENT, timeout: reportWorkflowDeps.confirmWindow })).payload;
          } catch {
            // The window ran out with no answer: is the starter still here?
            const stillMember = await step.do(`check starter is still a member ${window}`, DB_STEP, async () => (await currentRole(env.AUTH_DB, userId, orgId)) !== null);
            if (!stillMember) {
              await step.do("cancel: starter removed", DB_STEP, () => asCompany((query) => stop(query, "cancelled", REASONS.starterRemoved)));
              log("cancelled_starter_removed");
              return { status: "cancelled", reason: REASONS.starterRemoved };
            }
          }
        }
        if (answer === undefined) {
          await step.do("mark confirmation expired", DB_STEP, () => asCompany((query) => stop(query, "expired", REASONS.confirmExpired)));
          log("confirmation_expired");
          return { status: "expired", reason: REASONS.confirmExpired };
        }

        // An answer arrived. Check it, and the starter's rights, NOW.
        const decided = await step.do("apply size confirmation", DB_STEP, () =>
          asCompany(async (query): Promise<ReportOutcome | "go"> => {
            const ok = confirmPayload.safeParse(answer);
            // Only the person who started the report may answer for it.
            if (!ok.success || ok.data.userId !== userId) {
              await stop(query, "cancelled", REASONS.badConfirmation);
              return { status: "cancelled", reason: REASONS.badConfirmation };
            }
            const role = await currentRole(env.AUTH_DB, userId, orgId);
            if (role === null) {
              await stop(query, "cancelled", REASONS.starterRemoved);
              return { status: "cancelled", reason: REASONS.starterRemoved };
            }
            if (role !== "admin") {
              await stop(query, "refused", REASONS.starterLost);
              return { status: "refused", reason: REASONS.starterLost };
            }
            if (!ok.data.accept) {
              await stop(query, "cancelled", REASONS.declined);
              return { status: "cancelled", reason: REASONS.declined };
            }
            await query(CONFIRMED_SQL, [orgId, reportId]);
            return "go";
          }),
        );
        if (decided !== "go") {
          log(`stopped_at_confirmation_${decided.status}`);
          return decided;
        }
      }

      // 3. The period, one page (up to 3 months) per step. Each page is saved
      //    as it finishes, so a crash on page 3 does not read pages 1 and 2 again.
      const read: ReportPage[] = [];
      for (let page = 1; page <= pages; page++) {
        const { from, to } = pageRange(period, page);
        stage = `reading page ${page} of ${pages}`;
        read.push(
          await step.do(`read page ${page}`, DB_STEP, () =>
            asCompany(async (query) => {
              // Progress for tasks/get and get_report_status: what it is doing
              // in plain words, and how far it is (0 to 100). Writing the same
              // values twice is harmless.
              const note = `reading ${from.slice(0, 7)} to ${to.slice(0, 7)} (page ${page} of ${pages})`;
              await query(PROGRESS_SQL, [orgId, reportId, note, Math.round(((page - 1) / pages) * 100)]);
              return readPage(query, orgId, period, page);
            }),
          ),
        );
      }

      // 4. Pure maths on the saved pages: no database, same pages = same report.
      stage = "building the report";
      const report: SalesReport = await step.do("build report", async () => buildReport(period, read));

      // 5. Save it in Neon, if the starter may still do this. The UPDATE only
      //    moves a "running" row, so a retried save changes nothing the second time.
      stage = "saving the report";
      const saved = await step.do("save report", DB_STEP, () =>
        asCompany(async (query): Promise<"saved" | "refused" | "no_plan"> => {
          if ((await currentRole(env.AUTH_DB, userId, orgId)) !== "admin") {
            await stop(query, "refused", REASONS.starterLost);
            return "refused";
          }
          if (!(await planCovers())) {
            await stop(query, "refused", REASONS.planLost);
            return "no_plan";
          }
          await query(SAVE_REPORT_SQL, [orgId, reportId, JSON.stringify(report)]);
          return "saved";
        }),
      );
      if (saved === "refused") {
        log("refused_starter");
        return { status: "refused", reason: REASONS.starterLost };
      }
      if (saved === "no_plan") {
        log("refused_plan");
        return { status: "refused", reason: REASONS.planLost };
      }
      log("awaiting_approval");

      // 6. Wait for an admin's approval (step 14: the task shows input_required). While it waits, the run is asleep:
      //    it uses no CPU and costs nothing, and survives deploys. approve_report
      //    wakes it by sending the "approval" event.
      stage = "waiting for approval";
      let approval: unknown;
      try {
        approval = (await step.waitForEvent<ApprovalPayload>("wait for approval", { type: APPROVAL_EVENT, timeout: APPROVAL_TIMEOUT })).payload;
      } catch {
        // waitForEvent throws when the time runs out.
        await step.do("mark expired", DB_STEP, () => asCompany((query) => stop(query, "expired", REASONS.expired)));
        log("expired");
        return { status: "expired", reason: REASONS.expired };
      }

      // 7. Publish, but first check AGAIN, in the database, right now: the
      //    approver must still be an admin and the starter still a member.
      //    Rights can be lost between the approval and this moment.
      stage = "publishing the report";
      const published = await step.do("publish report", DB_STEP, () =>
        asCompany(async (query): Promise<ReportOutcome> => {
          const ok = approvalPayload.safeParse(approval);
          if (!ok.success) {
            await stop(query, "refused", REASONS.badApproval);
            return { status: "refused", reason: REASONS.badApproval };
          }
          const approverId = ok.data.approverId;
          if ((await currentRole(env.AUTH_DB, approverId, orgId)) !== "admin") {
            await stop(query, "refused", REASONS.approverLost);
            return { status: "refused", reason: REASONS.approverLost };
          }
          if (!(await currentRole(env.AUTH_DB, userId, orgId))) {
            await stop(query, "refused", REASONS.starterGone);
            return { status: "refused", reason: REASONS.starterGone };
          }
          if (!(await planCovers())) {
            await stop(query, "refused", REASONS.planLost);
            return { status: "refused", reason: REASONS.planLost };
          }
          await query(PUBLISH_SQL, [orgId, reportId, approverId]);
          return { status: "published", approvedBy: approverId };
        }),
      );
      log(published.status === "published" ? "published" : "refused_at_publish");
      return published;
    } catch (error) {
      // A step ran out of retries (or a bug). Record WHERE it stopped, in plain
      // words, so get_report_status can tell the model what to do next. Then
      // let the run end as "errored", so the dashboard shows it too.
      log(`failed_${stage.split(" ")[0]}`);
      const reason = REASONS.failed(stage);
      await step.do("record failure", DB_STEP, () => asCompany((query) => stop(query, "failed", reason)));
      throw error;
    }
  }
}
