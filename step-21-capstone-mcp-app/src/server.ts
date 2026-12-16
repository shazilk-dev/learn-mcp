import { McpServer } from "@modelcontextprotocol/server";
import type { Db } from "./db";
import { toolHelpers } from "./tool-helpers";
import type { Members } from "./members";
import type { SettingsStore } from "./settings";
import type { TenantContext } from "./tenant";
import { registerCompanyTools } from "./company-tools";
import { guardTools } from "./guard";
import type { AuditSink } from "./audit";
import type { Confirmations } from "./confirm";
import { registerWidgets } from "./widgets";
import { registerStockTools } from "./stock-tools";
import { registerOrderTools } from "./order-tools";
import { registerCatalogTools } from "./catalog-tools";
import type { OrderClock } from "./order-runs";
import { registerResources } from "./resources";
import { registerPrompts } from "./prompts";

// What a request's server needs besides the database, each already bound to the
// caller's company.
export interface Services {
  members: Members;
  settings: SettingsStore;
  // Step 16: where audit rows go, how to run work after the answer is sent, and
  // the sealed confirmations that tools changing the whole company ask for.
  audit: AuditSink;
  waitUntil: (work: Promise<unknown>) => void;
  confirm: Confirmations;
  // Phase 5: each purchase order's clock (order-runs.ts, order-workflow.ts).
  clock: OrderClock;
}

// Built once per request (see index.ts): a brand new McpServer that only knows
// THIS caller's company, so nothing can leak between requests or companies.
// `db` is the shared database, already locked to the caller's company by the
// router; every query also runs under row-level security.
export function createServer(db: Db, who: TenantContext, services: Services): McpServer {
  // Step 16: a retried confirmation comes back with a requestState. It is
  // attacker-controlled input, so every one is verified (signature, expiry, bound
  // to this company and user) before any tool code sees it.
  const server = new McpServer(
    { name: "learn-mcp-step-21", title: "Stockroom Inventory", version: "1.0.0" },
    {
      requestState: { verify: services.confirm.verify },
      instructions:
        "Stockroom Inventory: stock, suppliers and purchase orders for the signed-in user's shop. " +
        "Staff often write in Roman Urdu or simple English: answer in the language they use, in short sentences. " +
        "In this app 'order' means buying stock from a supplier (a purchase order), never food: 'what should we order' is a stock question, so call suggest_reorder, don't ask what they want to eat. " +
        "Pick the screen from what the person wants: a stock question -> show_stock; what to order ('kya mangwana hai', 'what should we order') -> suggest_reorder; " +
        "one order -> get_purchase_order; an overview ('dukaan kaisi chal rahi hai') -> show_dashboard. Each also answers in text. " +
        "When the reorder form is open the person adds items with its own Add to order button: never add the same items again with add_to_order, because adding to a line already on the draft adds on top.",
    },
  );

  const helpers = toolHelpers(db, who);
  // Must come before any registerTool call: it wraps every tool with the scope
  // check, the audit row, one log line and one trace span (src/guard.ts).
  guardTools(server, who, services.audit, services.waitUntil);

  // Step 7's company tools: which company, its settings and its people.
  registerCompanyTools(server, db, who, services, helpers);
  // The four ui:// screens: stock table, reorder form, order card, dashboard.
  registerWidgets(server);
  // The inventory: stock, purchase orders, and the catalog (PLAN.md 2.4).
  registerStockTools(server, db, who, services, helpers);
  registerOrderTools(server, db, who, services, helpers);
  registerCatalogTools(server, db, who, services, helpers);
  // Phase 5: supplier terms and the catalog as resources, and ready-made prompts.
  registerResources(server, db, who, helpers);
  registerPrompts(server);

  return server;
}
