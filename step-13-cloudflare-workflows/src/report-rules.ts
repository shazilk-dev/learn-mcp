import { z } from "zod";

// Step 13: the shapes, limits and messages of the report Workflow, with no
// runtime imports, so the tools, the Workflow (report-workflow.ts) and the
// tests in plain Node can all share them.

// What start_sales_report passes in: the tenant envelope (company, user,
// request; never a role, so nothing here can trust a role that is out of date),
// the run's id and the year.
export const reportParams = z.object({
  envelope: z.object({ orgId: z.string().min(1), userId: z.string().min(1), requestId: z.string().min(1) }),
  reportId: z.string().uuid(),
  year: z.number().int().min(2000).max(2100),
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

export type ReportOutcome =
  | { status: "published"; approvedBy: string }
  | { status: "refused" | "expired" | "unknown_report"; reason: string };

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
  failed: (stage: string) =>
    `Failed while ${stage}: the sales database could not be reached after several tries. Nothing was published. Start a new report with start_sales_report; it begins again from the first quarter.`,
} as const;

