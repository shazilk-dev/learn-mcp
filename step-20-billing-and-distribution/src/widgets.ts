import type { McpServer } from "@modelcontextprotocol/server";
import { registerAppResource, RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import { WIDGET_HTML } from "./widgets-generated";

// The six screens (MCP Apps, standard APIs only). Each is a `ui://` resource:
// one self-contained HTML page (React, built by scripts/build-widgets.ts) that the
// host shows in a sandboxed frame. A tool points to its screen with
// `_meta.ui.resourceUri` (see server.ts).
//
// The pages hold NO company data. They are the same for everyone, and everything
// a page shows arrives later in a tool result, which the server built for the
// signed-in company only. A page never sends a company or user id back either:
// it calls the same tools, and the sign-in decides whose data they touch.
export const WIDGET_URI = {
  ordersTable: "ui://stockroom/orders-table.html",
  salesChart: "ui://stockroom/sales-chart.html",
  orderForm: "ui://stockroom/order-form.html",
  // Step 14: a report's progress, then the finished report.
  taskStatus: "ui://stockroom/task-status.html",
  // Step 19: the dashboard, composed from the views the model chose.
  dashboard: "ui://stockroom/dashboard.html",
  // Step 20: the plan and usage, with no checkout inside it.
  myPlan: "ui://stockroom/my-plan.html",
} as const;

const SCREENS = [
  { key: "orders-table", uri: WIDGET_URI.ordersTable, title: "Orders table", description: "A table of the company's orders, with paging and the lines of each order." },
  { key: "sales-chart", uri: WIDGET_URI.salesChart, title: "Sales chart", description: "A bar chart of sales by month, product or customer, with a table of the numbers." },
  { key: "order-form", uri: WIDGET_URI.orderForm, title: "New order form", description: "A form to find a customer and products and create a sales order." },
  { key: "task-status", uri: WIDGET_URI.taskStatus, title: "Report status", description: "A sales report's progress while it runs, then the finished report." },
  { key: "dashboard", uri: WIDGET_URI.dashboard, title: "Sales dashboard", description: "An overview made of the views the request needs: key figures, charts, rankings, orders, forecast, draft, import and report status." },
  { key: "my-plan", uri: WIDGET_URI.myPlan, title: "Plan and usage", description: "The company's plan, this month's usage against its limits, and links to upgrade on a page outside the chat." },
] as const;

export function registerWidgets(server: McpServer): void {
  for (const screen of SCREENS) {
    registerAppResource(
      server,
      screen.title,
      screen.uri,
      // No csp: the page loads nothing from outside, so the host's default (block everything) is right.
      { description: screen.description, mimeType: RESOURCE_MIME_TYPE, _meta: { ui: { prefersBorder: true } } },
      async () => ({
        contents: [{ uri: screen.uri, mimeType: RESOURCE_MIME_TYPE, text: WIDGET_HTML[screen.key], _meta: { ui: { prefersBorder: true } } }],
      }),
    );
  }
}
