import type { McpServer } from "@modelcontextprotocol/server";
import { registerAppResource, RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import { WIDGET_HTML } from "./widgets-generated";

// The screens (MCP Apps, standard APIs only). Each is a `ui://` resource:
// one self-contained HTML page (React, built by scripts/build-widgets.ts) that the
// host shows in a sandboxed frame. A tool points to its screen with
// `_meta.ui.resourceUri` (see server.ts).
//
// The pages hold NO company data. They are the same for everyone, and everything
// a page shows arrives later in a tool result, which the server built for the
// signed-in company only. A page never sends a company or user id back either:
// it calls the same tools, and the sign-in decides whose data they touch.
// Phase 4 adds the four inventory screens: stock table, reorder form,
// purchase-order card and KPI dashboard.
export const WIDGET_URI = {} as const satisfies Record<string, `ui://${string}`>;

const SCREENS: readonly { key: string; uri: string; title: string; description: string }[] = [];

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
