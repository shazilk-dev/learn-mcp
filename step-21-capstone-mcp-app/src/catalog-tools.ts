import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { applyPriceList, checkPriceList, MAX_CSV_CHARS, saveProduct, saveSupplier, supplierTerms, type PriceListCheck } from "./catalog";
import { confirmationFields, confirmationInput } from "./confirm";
import type { Db, Query } from "./db";
import { sku, supplierName } from "./inputs";
import { formatRs, paisaToRs } from "./money";
import type { Services } from "./server";
import type { TenantContext } from "./tenant";
import type { ToolHelpers } from "./tool-helpers";

// ---------------------------------------------------------------------------
// The catalog tools: supplier terms (for everyone), and the manager's edits:
// products, suppliers and supplier price lists (CSV). Rules and SQL: catalog.ts.
// ---------------------------------------------------------------------------

const readOnly = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;
// Saving the same values twice changes nothing more.
const save = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;

const supplierOut = z.object({
  name: z.string(),
  whatsapp: z.string(),
  payment_days: z.number(),
  return_window_days: z.number(),
  return_terms: z.string(),
  lead_time_days: z.number(),
  notes: z.string(),
});

const termsText = (s: z.infer<typeof supplierOut>) =>
  `${s.name} (${s.whatsapp}): pays in ${s.payment_days} days, delivers in ${s.lead_time_days} days, returns within ${s.return_window_days} days.` +
  `${s.return_terms ? ` Return terms: ${s.return_terms}` : ""}${s.notes ? ` Notes: ${s.notes}` : ""}`;

export function registerCatalogTools(server: McpServer, db: Db, who: TenantContext, services: Services, helpers: ToolHelpers): void {
  const { asCompany, guarded } = helpers;
  const inShop = <T>(work: (query: Query) => Promise<T>) => db.forTenant(who.orgId, work);
  void services;

  server.registerTool(
    "get_supplier_terms",
    {
      title: "Supplier terms",
      description:
        "Shows a supplier's terms: WhatsApp number, payment days, delivery lead time, return window and return terms, and notes; with no name, lists " +
        "every supplier. Use it for 'is supplier ka return kitne din mein', 'when do we pay X', 'who supplies...', or before claiming a shortage.",
      inputSchema: z.object({ supplier: supplierName.optional().describe("The supplier's name or a unique part of it. Leave out to list all.") }),
      outputSchema: z.object({ suppliers: z.array(supplierOut.extend({ products: z.number() })) }),
      annotations: readOnly,
    },
    async (args) =>
      asCompany("get_supplier_terms", async (query) => {
        const suppliers = await supplierTerms(query, who, args.supplier);
        return { content: [{ type: "text" as const, text: suppliers.map(termsText).join("\n") || "No suppliers yet." }], structuredContent: { suppliers } };
      }),
  );

  server.registerTool(
    "save_product",
    {
      title: "Add or change a product",
      description:
        "Managers and the owner only. Adds a product (a new sku: give name, category and unit) or changes the given fields of an existing one " +
        "(name, category, unit, reorder point, switched on or off). Optionally sets a supplier's price for it (and makes that supplier preferred, " +
        "the one suggest_reorder and add_to_order use). A new product starts with 0 in stock: use record_stock_count to put in what is on the shelf. " +
        "Staff get a 403 error.",
      inputSchema: z.object({
        sku: sku.describe("The product's sku. A sku not used yet adds a new product."),
        name: z.string().min(1).max(120).optional(),
        category: z.string().min(1).max(60).optional().describe("Like Rice, Oil, Tea, Flour, Sugar, Pulses, Spices."),
        unit: z.enum(["bag", "kg", "carton", "piece"]).optional().describe("What stock is counted in."),
        reorder_point: z.number().int().min(0).max(1_000_000).optional().describe("Order more when stock falls to this."),
        active: z.boolean().optional().describe("false switches it off (history stays)."),
        supplier: supplierName.optional().describe("Set this supplier's price for the product."),
        unit_cost_rs: z.number().min(0.01).max(1_000_000_000).optional().describe("That supplier's price per unit, in rupees (paisa are rounded to 2 decimals)."),
        pack_size: z.number().int().min(1).max(10_000).optional().describe("Units per supplier pack (orders are rounded up to it)."),
        preferred: z.boolean().optional().describe("Make this supplier the one to order from."),
      }),
      outputSchema: z.object({
        created: z.boolean(),
        product: z.object({ sku: z.string(), name: z.string(), category: z.string(), unit: z.string(), reorder_point: z.number(), active: z.boolean() }),
        supplier_price: z.object({ supplier: z.string(), unit_cost_rs: z.number(), pack_size: z.number(), preferred: z.boolean() }).optional(),
      }),
      annotations: save,
    },
    async (args) =>
      asCompany("save_product", async (query) => {
        const r = await saveProduct(query, who, args);
        const p = r.product;
        const text =
          `${r.created ? "Added" : "Saved"} ${p.sku} ${p.name} (${p.category}, per ${p.unit}, reorder at ${p.reorder_point}${p.active ? "" : ", switched off"}).` +
          (r.supplier_price ? ` ${r.supplier_price.supplier}: ${formatRs(r.supplier_price.unit_cost_rs)}${r.supplier_price.preferred ? " (preferred)" : ""}.` : "");
        return { content: [{ type: "text" as const, text }], structuredContent: r };
      }),
  );

  server.registerTool(
    "save_supplier",
    {
      title: "Add or change a supplier",
      description:
        "Managers and the owner only. Adds a supplier (a new name: give the WhatsApp number) or changes the given fields of the supplier with exactly " +
        "this name: WhatsApp number, payment days, lead time, return window and terms, notes, switched on or off. Staff get a 403 error.",
      inputSchema: z.object({
        name: z.string().min(1).max(120).describe("The supplier's full name (exact name to change an existing one)."),
        whatsapp: z.string().regex(/^\+92[0-9]{10}$/, "A Pakistani number in the form +923001234567.").optional().describe("Like +923001234567."),
        payment_days: z.number().int().min(0).max(180).optional(),
        return_window_days: z.number().int().min(0).max(90).optional().describe("Days after delivery to claim short or damaged goods."),
        return_terms: z.string().max(500).optional(),
        lead_time_days: z.number().int().min(0).max(60).optional().describe("Days from order to delivery."),
        notes: z.string().max(1000).optional(),
        active: z.boolean().optional(),
      }),
      outputSchema: z.object({ created: z.boolean(), supplier: supplierOut.extend({ active: z.boolean() }) }),
      annotations: save,
    },
    async (args) =>
      asCompany("save_supplier", async (query) => {
        const r = await saveSupplier(query, who, args);
        return { content: [{ type: "text" as const, text: `${r.created ? "Added" : "Saved"}. ${termsText(r.supplier)}` }], structuredContent: r };
      }),
  );

  const changeOut = z.object({ row: z.number(), sku: z.string(), name: z.string(), old_cost_rs: z.number().optional(), new_cost_rs: z.number() });
  const summarize = (c: PriceListCheck) => ({
    supplier: c.supplier,
    rows_ok: c.ok.length,
    rows_rejected: c.rejected.length,
    rejected: c.rejected.slice(0, 50),
    changes: c.ok.slice(0, 30).map((r) => ({ row: r.row, sku: r.sku, name: r.name, ...(r.oldCostPaisa !== undefined ? { old_cost_rs: paisaToRs(r.oldCostPaisa) } : {}), new_cost_rs: paisaToRs(r.newCostPaisa) })),
  });

  server.registerTool(
    "import_price_list",
    {
      title: "Import a supplier price list",
      description:
        "Managers and the owner only. Reads a supplier's price list as CSV text (a header row with sku and unit_cost columns; pack_size and " +
        "supplier_sku optional) and updates that supplier's prices. mode 'preview' (default) changes nothing and lists the price changes and every " +
        "rejected row with its row number and reason (unknown sku, not a price, a formula cell). mode 'apply' writes the good rows in one go after the " +
        "user confirms (a form, or a confirmation_token plus the word to type; the USER types it). Staff get a 403 error.",
      inputSchema: z.object({
        supplier: supplierName,
        csv: z.string().min(10).max(MAX_CSV_CHARS).describe("The price list as CSV text, header row first, e.g. 'sku,unit_cost\\nRICE-BAS-25,9450'."),
        mode: z.enum(["preview", "apply"]).default("preview"),
        ...confirmationInput,
      }),
      outputSchema: z.object({
        supplier: z.string().optional(),
        applied: z.boolean().optional(),
        rows_ok: z.number().optional(),
        rows_rejected: z.number().optional(),
        rejected: z.array(z.object({ row: z.number(), reason: z.string() })).optional(),
        changes: z.array(changeOut).optional(),
        ...confirmationFields,
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (args, ctx) =>
      guarded("import_price_list", null, async () => {
        const check = await inShop((query) => checkPriceList(query, who, args.supplier, args.csv));
        const s = summarize(check);
        const rejectedText = s.rejected.length ? `\nRejected rows:\n${s.rejected.map((r) => `- row ${r.row}: ${r.reason}`).join("\n")}` : "";
        const changesText = s.changes.map((c) => `- ${c.sku} ${c.name}: ${c.old_cost_rs !== undefined ? formatRs(c.old_cost_rs) : "new"} -> ${formatRs(c.new_cost_rs)}`).join("\n");
        if (args.mode === "preview") {
          const text = `Preview for ${s.supplier} (nothing changed): ${s.rows_ok} price(s) ready, ${s.rows_rejected} row(s) rejected.\n${changesText}${rejectedText}\nTo save, call again with mode 'apply'.`;
          return { content: [{ type: "text" as const, text }], structuredContent: { ...s, applied: false } };
        }
        if (!s.rows_ok) return { content: [{ type: "text" as const, text: `Nothing to apply: every row was rejected.${rejectedText}` }], structuredContent: { ...s, applied: false } };
        const gate = await services.confirm.gate(ctx, "import_price_list", args, {
          summary: `Update ${s.rows_ok} price(s) of ${s.supplier} from this list (${s.rows_rejected} row(s) rejected and skipped).`,
          note: "New prices are used for every order from now on.",
          word: "APPLY",
        });
        if (!gate.proceed) return gate.result as never;
        // Checked again inside the writing transaction, so it applies what the
        // database holds now, not what it held when the person was asked.
        const applied = await inShop(async (query) => {
          const fresh = await checkPriceList(query, who, args.supplier, args.csv);
          await applyPriceList(query, who, fresh);
          return summarize(fresh);
        });
        const text = `Applied ${applied.rows_ok} price(s) for ${applied.supplier}; ${applied.rows_rejected} row(s) skipped.${rejectedText}`;
        return { content: [{ type: "text" as const, text }], structuredContent: { ...applied, applied: true } };
      }),
  );
}
