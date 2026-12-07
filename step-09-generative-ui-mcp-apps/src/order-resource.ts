import { ResourceNotFoundError, ResourceTemplate, type McpServer } from "@modelcontextprotocol/server";
import { ToolProblem, type Db } from "./db";
import { getOrder, NO_SUCH_ORDER, ORDER_NUMBER } from "./orders";
import type { SettingsStore } from "./settings";
import type { ToolHelpers } from "./tool-helpers";
import type { TenantContext } from "./tenant";

// One order as a resource: stockroom://orders/SO-0042. The address has NO
// company in it. Two companies can each have an SO-0042; the token decides
// whose is read. Nothing is listed (there are too many; list_orders pages them).
export function registerOrderResource(server: McpServer, db: Db, who: TenantContext, settings: SettingsStore, logger: ToolHelpers["logger"]): void {
  server.registerResource(
    "order",
    new ResourceTemplate("stockroom://orders/{orderNumber}", { list: undefined }),
    {
      title: "A sales order",
      description: "One sales order of your company with its lines, by order number (for example stockroom://orders/SO-0042).",
      mimeType: "application/json",
      // The answer depends on who asks: no shared cache may hand it to someone else.
      cacheHint: { ttlMs: 0, cacheScope: "private" },
    },
    async (uri, variables) => {
      const log = logger("resource:order");
      const orderNumber = String(variables.orderNumber ?? "");
      // Another company's order, a missing one and a badly written one all read the same.
      const missing = () => new ResourceNotFoundError(uri.href, NO_SUCH_ORDER);
      if (!ORDER_NUMBER.test(orderNumber)) {
        log("refused");
        throw missing();
      }
      let found;
      try {
        found = await db.forTenant(who.orgId, async (query) => {
          const order = await getOrder(query, who.orgId, orderNumber);
          return order ? { ...order, currency: (await settings.get(query)).currency } : null;
        });
      } catch (error) {
        log("db_unavailable");
        // Never the database's own message.
        throw error instanceof ToolProblem ? error : new Error("The sales database could not answer right now. Try again in a minute.");
      }
      if (!found) {
        log("refused");
        throw missing();
      }
      log("ok");
      return { contents: [{ uri: uri.href, mimeType: "application/json", text: JSON.stringify(found) }] };
    },
  );
}
