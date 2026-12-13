import { z } from "zod";
import { traceCarrier } from "./observe";

// Steps 13 and 14: the shapes, limits and messages of the report Workflow,
// with no runtime imports, so the tools, the task methods, the Workflow
// (report-workflow.ts) and the tests in plain Node can all share them.

// What the tools pass in: the tenant envelope (company, user, request; never a
// role, so nothing here can trust a role that is out of date), the run's id and
// the period (step 13 always asked for one calendar year: January + 12 months).
export const reportParams = z.object({
  envelope: z.object({ orgId: z.string().min(1), userId: z.string().min(1), requestId: z.string().min(1) }),
  reportId: z.string().uuid(),
  fromMonth: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/),
  months: z.number().int().min(1).max(36),
  // Step 17: the trace of the tool call that started this run.
  trace: traceCarrier.optional(),
});
export type ReportParams = z.infer<typeof reportParams>;

// What approve_report sends. Only our own tool can send an event to a run (it
// needs the Worker's binding), and it puts the VERIFIED caller's id here.
export const APPROVAL_EVENT = "approval";
export const approvalPayload = z.object({ approverId: z.string().min(1), requestId: z.string().min(1) });
export type ApprovalPayload = z.infer<typeof approvalPayload>;

// A manager may be away for a few days. After that the run ends as "expired"
// and the model can start a new one.
export const APPROVAL_TIMEOUT = "7 days";

// Reading and writing Neon: a sleeping database or a network blip is retried 3
// times, waiting 10 s, 20 s, 40 s. One try may take at most a minute.
export const DB_STEP = { retries: { limit: 3, delay: "10 seconds", backoff: "exponential" }, timeout: "1 minute" } as const;

// Step 14: a report longer than this many months waits in input_required until
// the person who started it confirms the size (it reads more data, for longer).
export const CONFIRM_ABOVE_MONTHS = 12;
// What tasks/update sends when that person answers the size question. As with
// approval, only our own code can send it (it needs the Worker's binding), and
// it puts the VERIFIED caller's id here, never an id from the client.
export const CONFIRM_EVENT = "size_confirmation";
export const confirmPayload = z.object({ userId: z.string().min(1), requestId: z.string().min(1), accept: z.boolean() });
export type ConfirmPayload = z.infer<typeof confirmPayload>;
// The run waits for the answer in one-hour windows, up to a day. Between two
// windows it checks that the starter is STILL in the company, so a task whose
// starter was removed while it waited is cancelled within the hour, not left
// hanging for a day.
export const CONFIRM_WINDOW = "1 hour";
export const CONFIRM_WINDOWS = 24;

export type ReportOutcome =
  | { status: "published"; approvedBy: string }
  | { status: "refused" | "expired" | "cancelled" | "unknown_report"; reason: string };

// The plain-words reasons the user and the model see (and get_report_status returns).
export const REASONS = {
  starterLost:
    "Refused: the admin who started this report is no longer an admin of the company (removed or demoted), so it was not saved. Nothing was published. An admin can start a new one.",
  approverLost:
    "Refused: the person who approved this report is no longer an admin of the company (removed or demoted) when it was due to be published. Nothing was published. Another admin can start a new report and approve it.",
  starterGone:
    "Refused: the person who started this report is no longer a member of the company, so it was not published. An admin can start a new report.",
  badApproval: "Refused: the approval could not be read. Nothing was published. Start a new report.",
  expired: `Expired: nobody approved this report within ${APPROVAL_TIMEOUT}. Nothing was published. Start a new report with start_sales_report if it is still needed.`,
  unknown: "This run has no matching report for its company and person, so it did nothing.",
  // Step 14: cancelled, with the reason in plain words.
  starterRemoved:
    "Cancelled: the person who started this report was removed from the company while it waited for their answer, so it did not run. Nothing was read or published.",
  declined: "Cancelled: you chose not to run this report. Nothing was read or published.",
  badConfirmation: "Cancelled: the answer to the size question could not be trusted (it did not come from the person who started the report). Nothing was read.",
  confirmExpired: `Expired: nobody confirmed this report within a day. Nothing was read or published. Start it again if it is still needed.`,
  cancelledByUser: (by: "starter" | "admin") =>
    by === "starter"
      ? "Cancelled by the person who started it. The background run was stopped; nothing was published."
      : "Cancelled by a company admin. The background run was stopped; nothing was published.",
  planLost:
    "Refused: the company's plan no longer includes year-end reports (cancelled or changed), so this one was stopped. Nothing was published.",
  notApproved: "Cancelled: an admin chose not to publish this report. Nothing was published.",
  failed: (stage: string) =>
    `Failed while ${stage}: the sales database could not be reached after several tries. Nothing was published. Start a new report with start_sales_report; it begins again from the first quarter.`,
} as const;

