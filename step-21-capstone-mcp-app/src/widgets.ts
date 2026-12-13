import type { McpServer } from "@modelcontextprotocol/server";
import { registerAppResource, RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import { WIDGET_HTML } from "./widgets-generated";

// The screens (MCP Apps, standard APIs only). Each is a `ui://` resource:
// one self-contained HTML page (React, built by scripts/build-widgets.ts) that the
// host shows in a sandboxed frame. A tool points to its screen with
// `_meta.ui.resourceUri` (registerAppTool in the tool files).
//
// The pages hold NO company data. They are the same for everyone, and everything
// a page shows arrives later in a tool result, which the server built for the
// signed-in company only. A page never sends a company or user id back either:
// it calls the same tools, and the sign-in decides whose data they touch.
export const WIDGET_URI = {
  stockTable: "ui://stockroom-inventory/stock-table.html",
  reorderForm: "ui://stockroom-inventory/reorder-form.html",
  orderCard: "ui://stockroom-inventory/order-card.html",
  dashboard: "ui://stockroom-inventory/dashboard.html",
} as const satisfies Record<string, `ui://${string}`>;

// `key` is the widget's file name (widgets/<key>.html), as build-widgets.ts names it.
const SCREENS: readonly { key: string; uri: string; title: string; description: string }[] = [
  { key: "stock-table", uri: WIDGET_URI.stockTable, title: "Stock table", description: "The shop's stock: units on hand, days left, on order, and a status chip per product (out, low, slow), with filters." },
  { key: "reorder-form", uri: WIDGET_URI.reorderForm, title: "Reorder form", description: "What to order now, with quantities the user can change, and a button that adds them to the suppliers' draft orders." },
  { key: "order-card", uri: WIDGET_URI.orderCard, title: "Purchase order", description: "One purchase order: lines, total, status timeline, approve and reject buttons for those allowed, and the WhatsApp link after approval." },
  { key: "dashboard", uri: WIDGET_URI.dashboard, title: "Shop dashboard", description: "Key figures (stock value, low and out items, orders waiting, deliveries due or late, shortages) and the fastest sellers." },
];

export function registerWidgets(server: McpServer): void {
  for (const screen of SCREENS) {
    registerAppResource(
      server,
      screen.title,
      screen.uri,
      // No csp: the page loads nothing from outside, so the host's default (block everything) is right.
      { description: screen.description, mimeType: RESOURCE_MIME_TYPE, _meta: { ui: { prefersBorder: true } } },
      async () => ({
        contents: [{ uri: screen.uri, mimeType: RESOURCE_MIME_TYPE, text: WIDGET_HTML[screen.key] ?? "", _meta: { ui: { prefersBorder: true } } }],
      }),
    );
  }
}
