import type { McpServer } from "@modelcontextprotocol/server";
import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import { z } from "zod";
import type { Db, Query } from "./db";
import { confirmationFields, confirmationInput } from "./confirm";
import { dashboard, suggestReorder } from "./insights";
import { MAX_LINES, MAX_QTY, page, qty, sku, supplierName } from "./inputs";
import { formatRs } from "./money";
import { findSupplier } from "./purchasing";
import type { Services } from "./server";
import { findProducts, previewCount, productDetail, recordCount, recordStockOut, stockRows, todayIn, type StockRow } from "./stock";
import type { TenantContext } from "./tenant";
import type { ToolHelpers } from "./tool-helpers";
import { WIDGET_URI } from "./widgets";

// ---------------------------------------------------------------------------
// The stock tools: what is on the shelf, what to order, how the shop is doing,
// and the two writes staff do every day (stock out at closing time, shelf
// counts). The rules and SQL live in stock.ts and insights.ts.
// ---------------------------------------------------------------------------

const STATUS = ["out", "low", "slow", "ok"] as const;
const readOnly = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;
const write = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false } as const;

const stockLineOut = z.object({
  sku: z.string(),
  name: z.string(),
  category: z.string(),
  unit: z.string(),
  on_hand: z.number(),
  on_order: z.number().describe("Units on orders that were sent to the supplier and have not arrived yet."),
  in_draft: z.number().describe("Units on draft orders that nobody has sent yet. NOT ordered until the draft is submitted and approved."),
  reorder_point: z.number(),
  avg_daily_sales: z.number().describe("Units sold per day, over the last 4 weeks."),
  days_of_cover: z.number().optional().describe("Days the stock lasts at that speed; missing when nothing sold."),
  status: z.enum(STATUS),
  supplier: z.string().optional(),
});

const stockLine = (r: StockRow): z.infer<typeof stockLineOut> => ({
  sku: r.sku,
  name: r.name,
  category: r.category,
  unit: r.unit,
  on_hand: r.onHand,
  on_order: r.onOrder,
  in_draft: r.inDraft,
  reorder_point: r.reorderPoint,
  avg_daily_sales: r.avgDailySales,
  ...(r.daysOfCover !== undefined ? { days_of_cover: r.daysOfCover } : {}),
  status: r.status,
  ...(r.supplier ? { supplier: r.supplier } : {}),
});

// The results the screens read (exported so test/widgets.test.ts can check the
// preview's sample data against them: the widget and the server can't drift).
export const showStockOut = z.object({
  counts: z.object({ products: z.number(), out: z.number(), low: z.number(), slow: z.number(), ok: z.number() }),
  total: z.number().describe("Products matching the filter."),
  items: z.array(stockLineOut),
});

export const reorderOut = z.object({
  reorder: z.array(
    z.object({
      sku: z.string(),
      name: z.string(),
      unit: z.string(),
      status: z.enum(["low", "out"]),
      on_hand: z.number(),
      on_order: z.number(),
      in_draft: z.number(),
      avg_daily_sales: z.number(),
      days_of_cover: z.number().optional(),
      suggested_qty: z.number(),
      pack_size: z.number(),
      unit_cost_rs: z.number().optional(),
      estimated_cost_rs: z.number().optional(),
      supplier: z.string().optional(),
      why: z.string(),
    }),
  ),
  slow: z.array(z.object({ sku: z.string(), name: z.string(), unit: z.string(), on_hand: z.number(), days_of_cover: z.number().optional(), advice: z.string() })),
  estimated_total_rs: z.number(),
});

export const dashboardOut = z.object({
  stock_value_rs: z.number(),
  products: z.number(),
  low: z.number(),
  out: z.number(),
  slow: z.number(),
  orders_waiting_approval: z.number(),
  waiting_value_rs: z.number(),
  deliveries_due: z.number(),
  deliveries_late: z.number(),
  shortages_this_month: z.object({ units_short: z.number(), units_damaged: z.number(), orders: z.number() }),
  fastest_movers: z.array(z.object({ sku: z.string(), name: z.string(), unit: z.string(), sold_last_28_days: z.number(), on_hand: z.number(), status: z.enum(STATUS) })),
  needs_attention: z.array(z.object({ sku: z.string(), name: z.string(), unit: z.string(), on_hand: z.number(), status: z.enum(STATUS) })),
});

const lineText = (l: z.infer<typeof stockLineOut>) =>
  `- ${l.sku} ${l.name}: ${l.on_hand} ${l.unit}${l.days_of_cover !== undefined ? `, ${l.days_of_cover} days left` : ""}${l.on_order ? `, ${l.on_order} on order` : ""}${l.in_draft ? `, ${l.in_draft} in a draft NOT sent yet` : ""} [${l.status}]`;

export function registerStockTools(server: McpServer, db: Db, who: TenantContext, services: Services, helpers: ToolHelpers): void {
  const { asCompany, guarded } = helpers;
  const inShop = <T>(work: (query: Query) => Promise<T>) => db.forTenant(who.orgId, work);

  registerAppTool(
    server,
    "show_stock",
    {
      _meta: { ui: { resourceUri: WIDGET_URI.stockTable } },
      title: "Show stock",
      description:
        "Shows the shop's stock: units on hand, days of stock left at the current selling speed, what is on order, and a status per product " +
        "(out, low = below the reorder point or fewer days left than the supplier needs to deliver, slow = over 60 days of stock or no sales). " +
        "Filter: all, low (includes out), out, slow; and by supplier. Use it for any stock question: 'stock kitna hai', 'kya khatam ho raha hai', " +
        "'what is low', 'chawal kitne bag hain'. Opens the STOCK TABLE screen (filter chips, more rows on request); elsewhere the same list comes back as text. " +
        "For what to ORDER use suggest_reorder; for one product's detail use get_product; for an overview use show_dashboard.",
      inputSchema: z.object({
        filter: z.enum(["all", "low", "out", "slow"]).default("all").describe("all (default), low (low and out), out, or slow."),
        supplier: supplierName.optional().describe("Only products whose preferred supplier is this one."),
        ...page,
      }),
      outputSchema: showStockOut,
      annotations: readOnly,
    },
    async (args) =>
      asCompany("show_stock", async (query) => {
        const settings = await services.settings.get(query);
        const supplier = args.supplier ? (await findSupplier(query, who, args.supplier)).name : undefined;
        const rows = (await stockRows(query, who, settings.low_stock_safety_days)).filter((r) => !supplier || r.supplier === supplier);
        const counts = { products: rows.length, out: 0, low: 0, slow: 0, ok: 0 };
        for (const r of rows) counts[r.status]++;
        const wanted = rows.filter((r) => args.filter === "all" || r.status === args.filter || (args.filter === "low" && r.status === "out"));
        // The most urgent first: out, then low (fewest days left first), slow, ok.
        const order = { out: 0, low: 1, slow: 2, ok: 3 };
        wanted.sort((a, b) => order[a.status] - order[b.status] || (a.daysOfCover ?? 1e9) - (b.daysOfCover ?? 1e9) || a.name.localeCompare(b.name));
        const items = wanted.slice(args.offset, args.offset + args.limit).map(stockLine);
        const head = `${counts.products} products: ${counts.out} out, ${counts.low} low, ${counts.slow} slow, ${counts.ok} fine.`;
        const more = wanted.length > args.offset + items.length ? `\n(${wanted.length - args.offset - items.length} more: ask for the next page with offset ${args.offset + items.length}.)` : "";
        return {
          content: [{ type: "text" as const, text: `${head}\n${items.map(lineText).join("\n") || "Nothing matches."}${more}` }],
          structuredContent: { counts, total: wanted.length, items },
        };
      }),
  );

  server.registerTool(
    "find_products",
    {
      title: "Find products",
      description:
        "Searches the shop's products by part of the name or sku (and optionally category), with stock on hand. Use it to find the right sku " +
        "before recording sales, counts, deliveries or orders, e.g. 'basmati', 'oil', 'TEA-'.",
      inputSchema: z.object({
        text: z.string().min(1).max(60).optional().describe("Part of the name or sku. Leave out to list all."),
        category: z.string().min(1).max(60).optional().describe("Part of the category name, like 'Rice' or 'Oil'."),
        include_inactive: z.boolean().default(false).describe("Also show products that are switched off."),
        ...page,
      }),
      outputSchema: z.object({
        total: z.number(),
        products: z.array(z.object({ sku: z.string(), name: z.string(), category: z.string(), unit: z.string(), active: z.boolean(), reorder_point: z.number(), on_hand: z.number() })),
      }),
      annotations: readOnly,
    },
    async (args) =>
      asCompany("find_products", async (query) => {
        const r = await findProducts(query, who, { ...(args.text ? { text: args.text } : {}), ...(args.category ? { category: args.category } : {}), includeInactive: args.include_inactive, limit: args.limit, offset: args.offset });
        const text = r.products.length
          ? `${r.total} found${r.total > r.products.length ? `, showing ${r.products.length}` : ""}:\n${r.products.map((p) => `- ${p.sku} ${p.name} (${p.category}): ${p.on_hand} ${p.unit}${p.active ? "" : " [switched off]"}`).join("\n")}`
          : "No product matches. Try a shorter part of the name.";
        return { content: [{ type: "text" as const, text }], structuredContent: r };
      }),
  );

  server.registerTool(
    "get_product",
    {
      title: "Show one product",
      description:
        "Shows one product in detail: stock on hand, days of stock left, status, what is on order, every supplier's price and pack size (which is " +
        "preferred), and its last 10 stock movements (sales, deliveries, counts). Use it for 'why does the register differ' or questions about one item.",
      inputSchema: z.object({ sku }),
      outputSchema: z.object({
        product: stockLineOut.extend({ active: z.boolean() }),
        suppliers: z.array(z.object({ supplier: z.string(), unit_cost_rs: z.number(), pack_size: z.number(), preferred: z.boolean(), lead_time_days: z.number() })),
        recent_movements: z.array(z.object({ kind: z.string(), qty_change: z.number(), reference: z.string().optional(), at: z.string() })),
      }),
      annotations: readOnly,
    },
    async (args) =>
      asCompany("get_product", async (query) => {
        const settings = await services.settings.get(query);
        const d = await productDetail(query, who, args.sku, settings.low_stock_safety_days);
        const product = { ...stockLine(d.stock), active: d.stock.active };
        const text = [
          lineText(product).slice(2),
          d.suppliers.map((s) => `${s.supplier}: ${formatRs(s.unit_cost_rs)} per ${product.unit}${s.pack_size > 1 ? `, packs of ${s.pack_size}` : ""}${s.preferred ? " (preferred)" : ""}`).join("\n") || "No supplier price yet.",
          d.recent_movements.length ? `Last movements:\n${d.recent_movements.map((m) => `- ${m.at.slice(0, 10)} ${m.kind} ${m.qty_change > 0 ? "+" : ""}${m.qty_change}${m.reference ? ` (${m.reference})` : ""}`).join("\n")}` : "",
        ]
          .filter(Boolean)
          .join("\n");
        return { content: [{ type: "text" as const, text }], structuredContent: { product, suppliers: d.suppliers, recent_movements: d.recent_movements } };
      }),
  );

  registerAppTool(
    server,
    "suggest_reorder",
    {
      _meta: { ui: { resourceUri: WIDGET_URI.reorderForm } },
      title: "Suggest what to order",
      description:
        "Suggests what to order now: every low or out product with a suggested quantity (enough for the supplier's lead time, the safety days and two " +
        "more weeks, minus stock, what is on sent orders and what is already in drafts, rounded up to the pack size) and its estimated cost; plus slow movers NOT to reorder. " +
        "Use it for 'kya mangwana hai', 'weekly reorder', 'what should I order', 'what should we order' (in this app an order is always a purchase order for the shop, never food). Opens the REORDER FORM screen, where the user changes quantities and " +
        "taps Add to order themselves: when the screen opens, do NOT also call add_to_order for those items (that would add them twice); say that the form is open and wait. " +
        "Without the screen, list the items and, once the user says which and how many, pass them to add_to_order.",
      inputSchema: z.object({ supplier: supplierName.optional().describe("Only this supplier's products.") }),
      outputSchema: reorderOut,
      annotations: readOnly,
    },
    async (args) =>
      asCompany("suggest_reorder", async (query) => {
        const settings = await services.settings.get(query);
        const supplier = args.supplier ? (await findSupplier(query, who, args.supplier)).name : undefined;
        const r = await suggestReorder(query, who, settings.low_stock_safety_days, supplier);
        const order = r.reorder.filter((s) => s.suggested_qty > 0);
        const text = [
          order.length
            ? `Suggested order (about ${formatRs(r.estimated_total_rs)}):\n${order.map((s) => `- ${s.sku} ${s.name}: ${s.suggested_qty} ${s.unit}${s.supplier ? ` from ${s.supplier}` : ""} (${s.why})`).join("\n")}`
            : "Nothing needs ordering right now.",
          r.reorder.some((s) => s.suggested_qty === 0 && s.on_order > 0) ? `Low but already ordered (sent to the supplier): ${r.reorder.filter((s) => s.suggested_qty === 0 && s.on_order > 0).map((s) => s.sku).join(", ")}` : "",
          r.reorder.some((s) => s.suggested_qty === 0 && s.on_order === 0) ? `Low, and only in a DRAFT that is NOT sent yet (nothing is ordered until someone submits it and a manager approves it): ${r.reorder.filter((s) => s.suggested_qty === 0 && s.on_order === 0).map((s) => `${s.sku} (${s.in_draft})`).join(", ")}` : "",
          r.slow.length ? `Don't reorder (slow): ${r.slow.slice(0, 8).map((s) => `${s.sku} (${s.advice})`).join("; ")}` : "",
        ]
          .filter(Boolean)
          .join("\n\n");
        return { content: [{ type: "text" as const, text }], structuredContent: r };
      }),
  );

  registerAppTool(
    server,
    "show_dashboard",
    {
      _meta: { ui: { resourceUri: WIDGET_URI.dashboard } },
      title: "Shop dashboard",
      description:
        "An overview of how the shop is doing: stock value at cost, how many products are low, out or slow, orders waiting for approval, deliveries " +
        "due or late, shortages this month and the fastest-selling products. Use it for overview questions: 'dukaan kaisi chal rahi hai', " +
        "'how are we doing', 'give me a summary', 'aaj ka haal'. Opens the DASHBOARD screen; elsewhere the same figures come back as text. " +
        "Call it for an overview even if another tool could give some of the numbers.",
      inputSchema: z.object({}),
      outputSchema: dashboardOut,
      annotations: readOnly,
    },
    async () =>
      asCompany("show_dashboard", async (query) => {
        const s = await services.settings.get(query);
        const d = await dashboard(query, who, s.low_stock_safety_days, s.time_zone);
        const text =
          `Stock value at cost: ${formatRs(d.stock_value_rs)} across ${d.products} products (${d.out} out, ${d.low} low, ${d.slow} slow).\n` +
          `Orders waiting for approval: ${d.orders_waiting_approval} (${formatRs(d.waiting_value_rs)}). Deliveries due: ${d.deliveries_due}, late: ${d.deliveries_late}.\n` +
          `Shortages this month: ${d.shortages_this_month.units_short} short and ${d.shortages_this_month.units_damaged} damaged units on ${d.shortages_this_month.orders} order(s).\n` +
          `Fastest sellers (4 weeks): ${d.fastest_movers.map((f) => `${f.name} ${f.sold_last_28_days} ${f.unit}`).join(", ") || "none yet"}.`;
        return { content: [{ type: "text" as const, text }], structuredContent: d };
      }),
  );

  server.registerTool(
    "record_stock_out",
    {
      title: "Record sales or stock out",
      description:
        "Records stock leaving the shop, MANY items in one call (up to 100): the day's sales at closing time (default), damaged goods, or own use. " +
        "Use it when staff list the day's sales in one message ('aaj 5 bag chawal, 3 tin ghee bika'): find each sku first, then send all lines at once. " +
        "All or nothing: stock never goes below zero, so if any line is more than is in stock, or a sku is unknown or repeated, NOTHING is saved and " +
        "the error lists every bad line with the stock there is. Fix them with the user and send all lines again. " +
        "Send every line of the person's message in ONE call, including a line that looks wrong: never drop it and save the others. " +
        "If you can see a line is wrong before calling, save nothing yet and ask about it first.",
      inputSchema: z.object({
        kind: z.enum(["sale", "damage", "own_use"]).default("sale").describe("sale (default), damage, or own_use."),
        lines: z.array(z.object({ sku, qty })).min(1).max(MAX_LINES).describe(`Up to ${MAX_LINES} lines, each sku once.`),
      }),
      outputSchema: z.object({
        kind: z.enum(["sale", "damage", "own_use"]),
        reference: z.string(),
        lines: z.array(z.object({ sku: z.string(), name: z.string(), unit: z.string(), qty: z.number(), before: z.number(), after: z.number() })),
      }),
      annotations: write,
    },
    async (args) =>
      asCompany("record_stock_out", async (query) => {
        const settings = await services.settings.get(query);
        const r = await recordStockOut(query, who, args.kind, args.lines, todayIn(settings.time_zone));
        const text = `Saved ${r.lines.length} line(s) as ${r.kind.replace("_", " ")} (${r.reference}):\n${r.lines.map((l) => `- ${l.sku} ${l.name}: ${l.qty} ${l.unit}, ${l.after} left`).join("\n")}`;
        return { content: [{ type: "text" as const, text }], structuredContent: r };
      }),
  );

  const countLineOut = z.object({ sku: z.string(), name: z.string(), unit: z.string(), expected: z.number(), counted: z.number(), difference: z.number(), large: z.boolean() });

  server.registerTool(
    "record_stock_count",
    {
      title: "Record a shelf count",
      description:
        "Records a shelf count, MANY items in one call: what was counted on the shelf per sku. It compares each with the register (what the system " +
        "expected), shows the differences, and corrects the register to match the shelf. If any difference is large it asks the user to confirm " +
        "first (a form, or a confirmation_token plus the word to type; the USER types it). All or nothing: an unknown or repeated sku saves nothing.",
      inputSchema: z.object({
        lines: z.array(z.object({ sku, counted: z.number().int().min(0).max(MAX_QTY).describe("Units counted on the shelf (0 if none).") })).min(1).max(MAX_LINES),
        note: z.string().max(300).optional().describe("For example 'Monday morning count, back store'."),
        ...confirmationInput,
      }),
      outputSchema: z.object({ count_id: z.number().optional(), lines: z.array(countLineOut).optional(), ...confirmationFields }),
      annotations: write,
    },
    async (args, ctx) =>
      guarded("record_stock_count", null, async () => {
        const preview = await inShop((query) => previewCount(query, who, args.lines));
        const large = preview.filter((l) => l.large);
        if (large.length) {
          const gate = await services.confirm.gate(ctx, "record_stock_count", args, {
            summary: `The shelf differs a lot from the register for: ${large.map((l) => `${l.sku} (register ${l.expected}, counted ${l.counted})`).join(", ")}. Saving corrects the register to the counted numbers.`,
            note: "Check these on the shelf once more.",
            word: "COUNT",
          });
          if (!gate.proceed) return gate.result as never;
        }
        const r = await inShop((query) => recordCount(query, who, args.lines, args.note ?? ""));
        const diffs = r.lines.filter((l) => l.difference !== 0);
        const text =
          `Count ${r.countId} saved: ${r.lines.length} product(s), ${diffs.length} different from the register.` +
          (diffs.length ? `\n${diffs.map((l) => `- ${l.sku} ${l.name}: register ${l.expected}, shelf ${l.counted} (${l.difference > 0 ? "+" : ""}${l.difference})`).join("\n")}\nThe register now matches the shelf.` : "");
        return { content: [{ type: "text" as const, text }], structuredContent: { count_id: r.countId, lines: r.lines } };
      }),
  );
}
