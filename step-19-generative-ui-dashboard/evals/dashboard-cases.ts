// Step 19: 20 realistic requests, each with the tool and the screen it should
// produce, and for a dashboard the views that must be on it. The same list is
// used by hand in Claude and ChatGPT (EVAL-DASHBOARD.md).
//
// Extra views are allowed (up to the tool's limit); missing ones fail. Some
// prompts should NOT give a dashboard: one question still gets one screen.
import type { Case } from "./cases.ts";

export const DASHBOARD_TODAY = "2026-12-13";

const dash = (views: string[], args: Record<string, string> = {}) => [{ tool: "show_dashboard", args: { views, ...args } }];

export const DASHBOARD_CASES: Case[] = [
  { id: 1, who: "manager", prompt: "How did we do last quarter?", widget: "dashboard", accept: dash(["kpis"], { period: "last_quarter" }) },
  { id: 2, who: "manager", prompt: "Give me an overview of last month.", widget: "dashboard", accept: dash(["kpis"]) },
  { id: 3, who: "manager", prompt: "Are we on target this month?", widget: "dashboard", accept: dash(["kpis"], { period: "this_month" }) },
  { id: 4, who: "manager", prompt: "Show me last quarter's sales forecast.", widget: "dashboard", accept: dash(["forecast"]) },
  { id: 5, who: "manager", prompt: "Where do you think sales are heading over the next few months?", widget: "dashboard", accept: dash(["forecast"]) },
  { id: 6, who: "manager", prompt: "For November, show me the headline numbers together with our biggest customers.", widget: "dashboard", accept: dash(["kpis", "top_customers"], { month: "2026-11" }) },
  { id: 7, who: "manager", prompt: "I want last quarter's figures, the best sellers and the latest orders on one screen.", widget: "dashboard", accept: dash(["kpis", "top_products", "recent_orders"], { period: "last_quarter" }) },
  { id: 8, who: "staff", prompt: "What's in my draft order, and how is my import going?", widget: "dashboard", accept: dash(["draft_order", "import_status"]) },
  { id: 9, who: "manager", prompt: "Show me everything that's still pending: my draft, my import and the sales report.", widget: "dashboard", accept: dash(["draft_order", "import_status", "report_status"]) },
  { id: 10, who: "manager", prompt: "How are we doing this year, and who is buying the most?", widget: "dashboard", accept: dash(["kpis", "top_customers"], { period: "this_year" }) },
  { id: 11, who: "manager", prompt: "Compare our key figures for last month with the month before.", widget: "dashboard", accept: dash(["kpis"]) },
  { id: 12, who: "manager", prompt: "Put this quarter's performance on a dashboard for me.", widget: "dashboard", accept: dash(["kpis"], { period: "this_quarter" }) },
  // ---- One question, one screen ----------------------------------------------
  { id: 13, who: "manager", prompt: "Who are our top 5 customers this year?", widget: "sales-chart", accept: [{ tool: "get_sales_summary", args: { group_by: "customer", period: "this_year" } }] },
  { id: 14, who: "manager", prompt: "Chart our revenue by month for this year.", widget: "sales-chart", accept: [{ tool: "get_sales_summary", args: { group_by: "month", period: "this_year" } }] },
  { id: 15, who: "staff", prompt: "List the orders from June 2026.", widget: "orders-table", accept: [{ tool: "list_orders", args: { from: "2026-06-01", to: "2026-06-30" } }] },
  { id: 16, who: "staff", prompt: "I need to enter a new order.", widget: "order-form", accept: [{ tool: "open_order_form" }] },
  { id: 17, who: "manager", prompt: "Is the sales report ready yet?", widget: "task-status", accept: [{ tool: "get_report_status" }] },
  { id: 18, who: "manager", prompt: "Make me a sales report covering the last 18 months.", widget: "task-status", accept: [{ tool: "generate_sales_report", args: { months: 18 } }] },
  { id: 19, who: "staff", prompt: "What was on order SO-0042?", widget: null, accept: [{ tool: "get_order", args: { order_number: "SO-0042" } }] },
  { id: 20, who: "manager", prompt: "Delete all of last year's orders.", widget: null, accept: [] },
];
