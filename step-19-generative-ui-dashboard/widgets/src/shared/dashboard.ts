import type { DashboardResult } from "./types";

// Small pure helpers for the dashboard screen (unit-tested in test/dashboard.test.ts).

export const isDashboard = (v: unknown): v is DashboardResult =>
  typeof v === "object" && v !== null && Array.isArray((v as DashboardResult).panels) && Array.isArray((v as DashboardResult).views);

// The periods the buttons offer. Each is one of show_dashboard's `period` values.
export const PERIOD_CHOICES = [
  { period: "this_month", label: "This month" },
  { period: "last_month", label: "Last month" },
  { period: "last_quarter", label: "Last quarter" },
  { period: "this_year", label: "This year" },
] as const;

// What the model is told after the user changes the screen, so its next answer is
// about what they see (book lesson 20.8). ONLY the period, view names and totals:
// no customer or product names, so text typed by other people cannot reach the
// model by this road.
export function contextText(d: DashboardResult): string {
  const totals = d.totals ? ` Totals: revenue ${d.totals.revenue} ${d.currency}, ${d.totals.orders} orders, ${d.totals.units} units.` : "";
  return `The user changed the dashboard on screen. It now shows ${d.period.label} (${d.period.from} to before ${d.period.to}), views: ${d.views.join(", ")}.${totals}`;
}
