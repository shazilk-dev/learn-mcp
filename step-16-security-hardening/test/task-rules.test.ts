// Step 14: the pure rules behind tasks/get and the Report status screen,
// without a server: how a Neon row becomes a task, who sees a form, and how
// the client's answers are read. The full flow runs in test/tasks.test.ts.
import { describe, expect, it } from "vitest";
import type { ReportRow } from "../src/reports";
import { INPUT_KEY, POLL_INTERVAL_MS, TASK_FAILED_CODE, readAnswer, reportStatusView, taskView } from "../src/task-rules";
import { MAX_POLLS, POLL_MS, clampProgress, isReportStatus, shouldPoll, statusLabel, userHint } from "../widgets/src/shared/report";
import type { ReportStatus } from "../widgets/src/shared/types";
import { table } from "./report-table";

const report = {
  from_month: "2026-01",
  to_month: "2026-12",
  month_count: 12,
  months: [],
  total_orders: 4,
  total_revenue: 4000,
  best_month: "2026-02",
  top_products: [],
  top_customers: [],
};
const row = (over: Record<string, unknown>) =>
  table.reportRow({ org_id: "org-a", report_id: "11111111-1111-4111-8111-111111111111", year: 2026, requested_by: "starter", status: "running", current_step: "reading page 1 of 4", ...over }) as unknown as ReportRow;
const starter = { userId: "starter", isAdmin: true };
const otherAdmin = { userId: "someone-else", isAdmin: true };
const member = { userId: "someone-else", isAdmin: false };

describe("a report row as an MCP task", () => {
  it("running is 'working', with the progress, the id and the poll interval", () => {
    const view = taskView(row({ progress: 25 }), starter, "PKR");
    expect(view).toMatchObject({ taskId: "11111111-1111-4111-8111-111111111111", status: "working", ttlMs: null, pollIntervalMs: POLL_INTERVAL_MS });
    expect(view.statusMessage).toBe("25% done: reading page 1 of 4.");
    expect(view).not.toHaveProperty("inputRequests");
  });

  it("the size question goes ONLY to the person who started it", () => {
    const waiting = row({ status: "awaiting_confirmation", months: 18, from_month: "2025-07" });
    const mine = taskView(waiting, starter, "PKR");
    expect(mine.status).toBe("input_required");
    expect(Object.keys(mine.inputRequests as object)).toEqual([INPUT_KEY.confirmSize]);
    // An admin of the same company sees it waiting, with no form to answer.
    for (const other of [otherAdmin, member]) {
      const theirs = taskView(waiting, other, "PKR");
      expect(theirs.status).toBe("working");
      expect(theirs).not.toHaveProperty("inputRequests");
    }
  });

  it("the approval form goes ONLY to admins, and shows the summary they approve", () => {
    const ready = row({ status: "awaiting_approval", report });
    const admin = taskView(ready, otherAdmin, "PKR");
    expect(admin.status).toBe("input_required");
    const form = (admin.inputRequests as Record<string, { params: { message: string } }>)[INPUT_KEY.approve]!;
    expect(form.params.message).toContain("4,000 PKR");
    const notAdmin = taskView(ready, member, "PKR");
    expect(notAdmin.status).toBe("working");
    expect(notAdmin).not.toHaveProperty("inputRequests");
    // And a non-admin never gets the unpublished report through the status view.
    expect(reportStatusView(ready as ReportRow, false, "PKR")).not.toHaveProperty("report");
    expect(reportStatusView(ready as ReportRow, true, "PKR")).toHaveProperty("report");
  });

  it("published is 'completed' and carries the report as the task's result", () => {
    const done = taskView(row({ status: "published", report, progress: 100, published_at: "2026-12-10T01:00:00Z" }), member, "PKR");
    expect(done.status).toBe("completed");
    expect(done.result?.structuredContent.report).toEqual(report);
  });

  it("cancelled stays cancelled; refused, failed and expired are 'failed' with the reason", () => {
    expect(taskView(row({ status: "cancelled", stop_reason: "Cancelled by you." }), starter, "PKR")).toMatchObject({ status: "cancelled", statusMessage: "Cancelled by you." });
    for (const status of ["refused", "failed", "expired"]) {
      const view = taskView(row({ status, stop_reason: `It ${status}.` }), starter, "PKR");
      expect(view).toMatchObject({ status: "failed", error: { code: TASK_FAILED_CODE, message: `It ${status}.`, data: { reportStatus: status } } });
    }
  });
});

describe("reading the answers sent with tasks/update", () => {
  const ask = (entry: unknown) => readAnswer({ [INPUT_KEY.approve]: entry }, INPUT_KEY.approve, "publish");
  it("accept + ticked is yes; accept + unticked or decline is no", () => {
    expect(ask({ action: "accept", content: { publish: true } })).toBe("yes");
    expect(ask({ action: "accept", content: { publish: false } })).toBe("no");
    expect(ask({ action: "decline" })).toBe("no");
  });
  it("a closed form, a missing answer or a wrong shape is no answer at all", () => {
    expect(ask({ action: "cancel" })).toBe("none");
    expect(ask({ action: "accept", content: { publish: "yes" } })).toBe("none");
    expect(ask({ action: "accept" })).toBe("none");
    expect(readAnswer({}, INPUT_KEY.approve, "publish")).toBe("none");
    expect(readAnswer(undefined, INPUT_KEY.approve, "publish")).toBe("none");
  });
});

describe("Report status screen helpers", () => {
  const status = (over: Partial<ReportStatus>): ReportStatus => ({ report_id: "r", status: "running", progress: 40, current_step: "reading page 2 of 4", ...over }) as ReportStatus;
  it("asks the server again only while the report is running", () => {
    expect(shouldPoll(status({}))).toBe(true);
    for (const s of ["awaiting_confirmation", "awaiting_approval", "published", "cancelled", "failed"]) expect(shouldPoll(status({ status: s }))).toBe(false);
    expect(POLL_MS * MAX_POLLS).toBe(10 * 60 * 1000);
  });
  it("labels each state in plain words", () => {
    expect(statusLabel(status({}))).toBe("40% done: reading page 2 of 4");
    expect(statusLabel(status({ status: "awaiting_approval" }))).toContain("admin");
    expect(statusLabel(status({ status: "cancelled", stop_reason: "Cancelled by you." }))).toBe("Cancelled by you.");
  });
  it("shows the person a plain hint, never the model's instructions with tool names", () => {
    for (const state of ["running", "awaiting_confirmation", "awaiting_approval"] as const) {
      const hint = userHint(status({ status: state, next_step: "call approve_report" }));
      expect(hint).toBeTruthy();
      expect(hint).not.toContain("_report");
    }
    expect(userHint(status({ status: "published" }))).toBeNull();
  });

  it("keeps the bar between 0 and 100 whatever arrives", () => {
    expect([clampProgress(-5), clampProgress(42.6), clampProgress(250), clampProgress("50"), clampProgress(Number.NaN)]).toEqual([0, 43, 100, 0, 0]);
  });
  it("recognises a status payload and nothing else", () => {
    expect(isReportStatus(status({}))).toBe(true);
    expect(isReportStatus({ report_id: 1 })).toBe(false);
    expect(isReportStatus(null)).toBe(false);
  });
});
