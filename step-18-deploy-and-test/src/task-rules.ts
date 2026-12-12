import { inputRequired, inputResponse, type InputRequests, type InputResponses } from "@modelcontextprotocol/server";
import { z } from "zod";
import { describePeriod, periodOf, type ReportRow, type SalesReport } from "./reports";

// ---------------------------------------------------------------------------
// Step 14: how a report row looks as an MCP TASK (io.modelcontextprotocol/tasks).
// Pure functions only (no database, no Workflow), so plain unit tests can check
// every mapping. tasks.ts uses them to answer tasks/get and tasks/update.
//
// The task lifecycle, and where each state comes from:
//   running                 -> working          (statusMessage: what it reads now)
//   awaiting_confirmation   -> input_required   (a form: "run this 18-month report?")
//   awaiting_approval       -> input_required   (a form: "publish this report?")
//   published               -> completed        (result: the report)
//   refused, failed, expired-> failed           (error: the reason, in plain words)
//   cancelled               -> cancelled        (statusMessage: why)
// ---------------------------------------------------------------------------

export const TASKS_EXTENSION = "io.modelcontextprotocol/tasks";
// How often a client should ask again. A report takes seconds to a minute, so
// 5 seconds is often enough to feel live and rare enough to cost nothing.
export const POLL_INTERVAL_MS = 5_000;
// The input request keys a client answers in tasks/update.
export const INPUT_KEY = { confirmSize: "confirm_size", approve: "approve_report" } as const;

export type TaskStatus = "working" | "input_required" | "completed" | "failed" | "cancelled";

export interface TaskView {
  // The SDK sends any extra fields as they are (a task is a plain JSON result).
  [field: string]: unknown;
  taskId: string;
  status: TaskStatus;
  statusMessage?: string;
  createdAt: string;
  lastUpdatedAt: string;
  // null = kept with no time limit: the record is our own Neon row, which is
  // never deleted (the Workflow run behind it is kept 3 days, but we don't need it).
  ttlMs: null;
  pollIntervalMs: number;
  inputRequests?: InputRequests;
  result?: { content: { type: "text"; text: string }[]; structuredContent: Record<string, unknown> };
  error?: { code: number; message: string; data?: Record<string, unknown> };
}

// Who is asking (from the verified token and a fresh role lookup).
export interface Caller {
  userId: string;
  isAdmin: boolean;
}

// The two questions, as standard form-mode elicitations. The forms are tiny on
// purpose: one yes/no field, so every client can draw them.
export const confirmForm = z.object({ run: z.boolean().describe("Yes: read the whole period. No: cancel the report.") });
export const approveForm = z.object({ publish: z.boolean().describe("Yes: publish the report. No: cancel it, nothing is published.") });

const money = (n: number, currency: string) => `${n.toLocaleString("en-US", { maximumFractionDigits: 2 })} ${currency}`;

// A short plain-text summary, for hosts that only show text (and for the model).
export function summaryText(report: SalesReport, currency: string): string {
  return [
    `${report.from_month} to ${report.to_month}: total ${money(report.total_revenue, currency)} from ${report.total_orders} orders. Best month: ${report.best_month ?? "none"}.`,
    `Top products: ${report.top_products.map((p) => `${p.name} (${money(p.revenue, currency)})`).join(", ") || "none"}.`,
    `Top customers: ${report.top_customers.map((c) => `${c.name} (${money(c.revenue, currency)})`).join(", ") || "none"}.`,
  ].join("\n");
}

export const taskStatusOf = (row: Pick<ReportRow, "status">): TaskStatus => {
  switch (row.status) {
    case "running":
      return "working";
    case "awaiting_confirmation":
    case "awaiting_approval":
      return "input_required";
    case "published":
      return "completed";
    case "cancelled":
      return "cancelled";
    default:
      return "failed";
  }
};

// The JSON-RPC error a failed task carries: a server error code, with the
// reason the model should pass on to the user.
export const TASK_FAILED_CODE = -32000;

export function taskView(row: ReportRow, caller: Caller, currency: string): TaskView {
  const base = {
    taskId: row.report_id,
    createdAt: row.created_at,
    lastUpdatedAt: row.updated_at,
    ttlMs: null,
    pollIntervalMs: POLL_INTERVAL_MS,
  };
  const period = describePeriod(periodOf(row));

  switch (row.status) {
    case "running":
      return { ...base, status: "working", statusMessage: `${row.progress}% done: ${row.current_step}.` };

    case "awaiting_confirmation":
      // Only the person who started it can answer. An admin looking on sees
      // that it is waiting, without a form they could not use.
      if (row.requested_by !== caller.userId) return { ...base, status: "working", statusMessage: "Waiting for the person who started it to confirm the size." };
      return {
        ...base,
        status: "input_required",
        statusMessage: `Waiting for you to confirm a ${row.months}-month report.`,
        inputRequests: {
          [INPUT_KEY.confirmSize]: inputRequired.elicit({
            mode: "form",
            message: `This sales report covers ${row.months} months (${period}), more than a year, so it reads much more data and takes longer. Run it?`,
            requestedSchema: confirmForm,
          }),
        },
      };

    case "awaiting_approval":
      // Only admins approve. The summary is shown in the form so they decide on what they read.
      if (!caller.isAdmin || !row.report) return { ...base, status: "working", statusMessage: "Ready, and waiting for an admin to approve it." };
      return {
        ...base,
        status: "input_required",
        statusMessage: "Ready. Waiting for an admin to approve publishing it.",
        inputRequests: {
          [INPUT_KEY.approve]: inputRequired.elicit({
            mode: "form",
            message: `The sales report is ready.\n${summaryText(row.report, currency)}\nPublish it for the company?`,
            requestedSchema: approveForm,
          }),
        },
      };

    case "published":
      return {
        ...base,
        status: "completed",
        statusMessage: "Published.",
        result: {
          content: [{ type: "text", text: `Sales report ${row.report_id}, published.\n${row.report ? summaryText(row.report, currency) : ""}`.trim() }],
          structuredContent: reportStatusView(row, caller.isAdmin, currency),
        },
      };

    case "cancelled":
      return { ...base, status: "cancelled", statusMessage: row.stop_reason ?? "Cancelled." };

    default:
      // refused, failed or expired: the run ended without a report.
      return {
        ...base,
        status: "failed",
        statusMessage: row.stop_reason ?? `The report ${row.status}.`,
        error: { code: TASK_FAILED_CODE, message: row.stop_reason ?? `The report ${row.status}.`, data: { reportStatus: row.status } },
      };
  }
}

// What the plain tools and the TaskStatus widget see: the same fields
// get_report_status returns. The report itself only once it is published, or
// to admins while it waits for approval.
export function reportStatusView(row: ReportRow, isAdmin: boolean, currency: string) {
  const showReport = row.report && (row.status === "published" || (row.status === "awaiting_approval" && isAdmin));
  return {
    report_id: row.report_id,
    year: row.year,
    from_month: row.from_month,
    months: row.months,
    status: row.status,
    finished: taskStatusOf(row) === "completed" || taskStatusOf(row) === "failed" || taskStatusOf(row) === "cancelled",
    progress: row.progress,
    current_step: row.current_step,
    ...(row.stop_reason ? { stop_reason: row.stop_reason } : {}),
    created_at: row.created_at,
    ...(row.published_at ? { published_at: row.published_at } : {}),
    currency,
    ...(showReport ? { report: row.report! } : {}),
  };
}

// What a client sent back in tasks/update, read as plain decisions.
// "accept" with the box ticked = yes; "decline", or "accept" with it unticked
// = no; "cancel" (the person closed the form) or anything else = no answer yet.
export type Answer = "yes" | "no" | "none";
export function readAnswer(responses: InputResponses | Record<string, unknown> | undefined, key: string, field: string): Answer {
  const view = inputResponse(responses, key);
  if (view.kind !== "elicit") return "none";
  if (view.action === "decline") return "no";
  if (view.action !== "accept") return "none";
  const value = view.content?.[field];
  return value === true ? "yes" : value === false ? "no" : "none";
}
