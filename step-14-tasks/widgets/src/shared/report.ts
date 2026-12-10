import type { ReportStarted, ReportStatus } from "./types";

// Step 14: small pure helpers for the TaskStatus widget (unit-tested in
// test/widgets.test.ts).

export const isReportStatus = (v: unknown): v is ReportStatus =>
  typeof v === "object" && v !== null && typeof (v as ReportStatus).report_id === "string" && typeof (v as ReportStatus).status === "string";
export const isReportStarted = (v: unknown): v is ReportStarted =>
  typeof v === "object" && v !== null && typeof (v as ReportStarted).report_id === "string";

// Ask again only while the report is really moving. A report that waits for a
// person (a size question, an approval) may wait for days, so the widget stops
// and offers a Refresh button instead of calling the server for nothing.
export const shouldPoll = (s: ReportStatus) => s.status === "running";
export const POLL_MS = 5_000;
// A safety stop: at most 10 minutes of asking from one screen.
export const MAX_POLLS = 120;

// The words under the progress bar.
export function statusLabel(s: ReportStatus): string {
  switch (s.status) {
    case "running":
      return `${clampProgress(s.progress)}% done: ${s.current_step}`;
    case "awaiting_confirmation":
      return "Waiting for you to confirm the size (more than 12 months).";
    case "awaiting_approval":
      return "Ready. Waiting for an admin to approve publishing it.";
    case "published":
      return "Published.";
    case "cancelled":
      return s.stop_reason ?? "Cancelled.";
    default:
      return s.stop_reason ?? `Stopped: ${s.status}.`;
  }
}

// A short hint for the PERSON looking at the screen. The tool result also has
// next_step, but that is written for the model (it names tools), so the screen
// never shows it.
export function userHint(s: ReportStatus): string | null {
  switch (s.status) {
    case "running":
      return "This screen updates by itself.";
    case "awaiting_confirmation":
      return "The person who started it can say yes or no in the chat.";
    case "awaiting_approval":
      return "An admin can publish it by approving it in the chat.";
    default:
      return null;
  }
}

// 0 to 100, whole numbers, whatever arrives.
export const clampProgress = (n: unknown) => (typeof n === "number" && Number.isFinite(n) ? Math.min(100, Math.max(0, Math.round(n))) : 0);
