import type { McpServer } from "@modelcontextprotocol/server";
import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import { z } from "zod";
import type { Db, Query } from "./db";
import { confirmationFields, confirmationInput } from "./confirm";
import { MAX_LINES, MAX_QTY, normalizePo, page, poNumber, qty, reason, sku, supplierName } from "./inputs";
import { formatRs } from "./money";
import {
  addToOrder,
  approveOrder,
  cancelOrder,
  checkApproval,
  checkCancel,
  findSupplier,
  getOrder,
  listOrders,
  orderRun,
  recordDelivery,
  rejectOrder,
  submitOrder,
  updateOrderLine,
  whatsPending,
  type OrderView,
} from "./purchasing";
import type { Services } from "./server";
import { hasRole, type TenantContext } from "./tenant";
import type { ToolHelpers } from "./tool-helpers";
import { WIDGET_URI } from "./widgets";

// ---------------------------------------------------------------------------
// The purchase-order tools: build a draft, submit it, a manager approves (with
// a WhatsApp link to send it) or rejects, deliveries are recorded against it.
// The rules and SQL live in purchasing.ts; this file is the tools' contract
// with the model: names, descriptions, schemas, annotations and short text.
// ---------------------------------------------------------------------------

const STATUSES = ["draft", "submitted", "approved", "rejected", "partially_received", "received", "cancelled"] as const;

const orderLineOut = z.object({
  sku: z.string(),
  name: z.string(),
  unit: z.string(),
  qty_ordered: z.number(),
  unit_cost_rs: z.number(),
  line_total_rs: z.number(),
  received: z.number(),
  damaged: z.number(),
  short: z.number(),
});
// The order's status is called order_status: the tools that ask to confirm
// also return a `status` ("needs_confirmation"), and one name must never mean
// two things ("cancelled" would: the order, or the person saying no?).
const orderFields = {
  po_number: z.string(),
  order_status: z.enum(STATUSES),
  supplier: z.string(),
  supplier_whatsapp: z.string(),
  note: z.string(),
  total_rs: z.number(),
  expected_on: z.string().optional().describe("Delivery expected on (YYYY-MM-DD), set at approval from the supplier's lead time."),
  lines: z.array(orderLineOut),
  timeline: z.array(z.object({ step: z.enum(["created", "submitted", "approved", "rejected", "cancelled"]), at: z.string(), by: z.string(), reason: z.string().optional() })),
  whatsapp_link: z.string().optional().describe("Only after approval: a wa.me link that opens the order message in WhatsApp. A PERSON taps it and presses send."),
  // What the CALLER may do with this order now (the order screen shows only these buttons).
  you_can: z.object({ approve: z.boolean(), reject: z.boolean(), cancel: z.boolean(), change_lines: z.boolean(), record_delivery: z.boolean() }),
};
// Exported for test/widgets.test.ts: the order screen's sample data is checked against it.
export const orderOut = z.object(orderFields);
type OrderOut = z.infer<typeof orderOut>;

const readOnly = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;
const write = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false } as const;

function orderText(o: OrderOut, headline = ""): string {
  const lines = o.lines.map((l) => `- ${l.sku} ${l.name}: ${l.qty_ordered} ${l.unit} x ${formatRs(l.unit_cost_rs)} = ${formatRs(l.line_total_rs)}${l.received || l.damaged || l.short ? ` (received ${l.received}, damaged ${l.damaged}, short ${l.short})` : ""}`);
  return [
    headline,
    `${o.po_number} to ${o.supplier}: ${o.order_status.replace("_", " ")}, total ${formatRs(o.total_rs)}${o.expected_on ? `, expected ${o.expected_on}` : ""}`,
    ...lines,
    o.whatsapp_link ? `Send it on WhatsApp (tap, check, press send): ${o.whatsapp_link}` : "",
  ]
    .filter(Boolean)
    .join("\n");
}

export function registerOrderTools(server: McpServer, db: Db, who: TenantContext, services: Services, helpers: ToolHelpers): void {
  const { asCompany, guarded } = helpers;
  // A tool that needs more than one transaction (look, ask the person, then
  // act) opens each one here, always for the caller's own company.
  const inShop = <T>(work: (query: Query) => Promise<T>) => db.forTenant(who.orgId, work);

  // People's names instead of user ids on the timeline. Names come from the
  // sign-in database; if it can't be reached the order still shows.
  async function withNames(order: OrderView, limitRs: number): Promise<OrderOut> {
    let names = new Map<string, string>();
    try {
      names = new Map((await services.members.list()).map((m) => [m.userId, m.name]));
    } catch {
      // keep ids out of sight; show a neutral label below
    }
    const name = (id: string) => (id === who.userId ? "you" : (names.get(id) ?? "a former team member"));
    const manager = hasRole(who, "admin");
    const open = ["draft", "submitted", "approved", "partially_received"].includes(order.status);
    const { status, ...rest } = order;
    return {
      ...rest,
      order_status: status,
      timeline: order.timeline.map((t) => ({ ...t, by: name(t.by) })),
      you_can: {
        approve: manager && order.status === "submitted" && (order.total_rs <= limitRs || who.role === "owner"),
        reject: manager && order.status === "submitted",
        cancel: manager && open,
        change_lines: order.status === "draft",
        record_delivery: order.status === "approved" || order.status === "partially_received",
      },
    };
  }
  const reply = (o: OrderOut, headline = "") => ({ content: [{ type: "text" as const, text: orderText(o, headline) }], structuredContent: o });

  server.registerTool(
    "list_purchase_orders",
    {
      title: "List purchase orders",
      description:
        "Lists the shop's purchase orders to suppliers, newest first, with status, supplier, number of lines and total in rupees. " +
        "Filter by status ('open' = draft, submitted, approved or partly received; default) or by supplier. " +
        "Use get_purchase_order to see one order's lines and buttons.",
      inputSchema: z.object({
        status: z.enum(["open", "all", ...STATUSES]).default("open").describe("Which orders: open (default), all, or one status."),
        supplier: supplierName.optional(),
        ...page,
      }),
      outputSchema: z.object({
        total: z.number(),
        orders: z.array(z.object({ po_number: z.string(), status: z.enum(STATUSES), supplier: z.string(), created_at: z.string(), expected_on: z.string().optional(), lines: z.number(), total_rs: z.number() })),
      }),
      annotations: readOnly,
    },
    async (args) =>
      asCompany("list_purchase_orders", async (query) => {
        const supplierId = args.supplier ? (await findSupplier(query, who, args.supplier)).id : undefined;
        const r = await listOrders(query, who, { status: args.status, ...(supplierId ? { supplierId } : {}), limit: args.limit, offset: args.offset });
        const text = r.orders.length
          ? `${r.total} order(s)${r.total > r.orders.length ? `, showing ${r.orders.length} from ${args.offset + 1}` : ""}:\n` +
            r.orders.map((o) => `- ${o.po_number} ${o.supplier}: ${o.status.replace("_", " ")}, ${o.lines} line(s), ${formatRs(o.total_rs)}`).join("\n")
          : "No orders match.";
        return { content: [{ type: "text" as const, text }], structuredContent: r };
      }),
  );

  registerAppTool(
    server,
    "get_purchase_order",
    {
      _meta: { ui: { resourceUri: WIDGET_URI.orderCard } },
      title: "Show a purchase order",
      description:
        "Shows one purchase order: its lines with prices and what has arrived, the total, its timeline (who created, submitted, approved), " +
        "what the caller may do with it now, and after approval the WhatsApp link to send it. Use it when the user names an order (PO-0007) " +
        "or asks about one order. Opens the ORDER CARD screen: managers and the owner can approve or reject there (they type the order number to " +
        "confirm), and after approval it has the WhatsApp button. Elsewhere the same order comes back as text.",
      inputSchema: z.object({ po_number: poNumber }),
      outputSchema: orderOut,
      annotations: readOnly,
    },
    async (args) =>
      guarded("get_purchase_order", null, async () => {
        const { order, limit } = await inShop(async (query) => ({ order: await getOrder(query, who, args.po_number), limit: (await services.settings.get(query)).approval_limit_rs }));
        return reply(await withNames(order, limit));
      }),
  );

  server.registerTool(
    "whats_pending",
    {
      title: "What needs attention",
      description:
        "Lists what someone in the shop must act on: orders waiting for a manager's approval, deliveries due today or late (more than 2 days past " +
        "the expected date), open shortage claims with the last day to claim from the supplier, and drafts not yet submitted. " +
        "Use it for 'kya pending hai', 'what's waiting', a morning check, or before calling a supplier.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        waiting_for_approval: z.array(z.object({ po_number: z.string(), supplier: z.string(), total_rs: z.number(), submitted_on: z.string() })),
        deliveries_due: z.array(z.object({ po_number: z.string(), supplier: z.string(), expected_on: z.string(), late: z.boolean() })),
        deliveries_late: z.array(z.object({ po_number: z.string(), supplier: z.string(), expected_on: z.string(), late: z.boolean() })),
        shortage_claims: z.array(z.object({ po_number: z.string(), supplier: z.string(), claim_by: z.string(), what: z.string(), return_terms: z.string() })),
        open_drafts: z.array(z.object({ po_number: z.string(), supplier: z.string(), total_rs: z.number() })),
      }),
      annotations: readOnly,
    },
    async () =>
      asCompany("whats_pending", async (query) => {
        const p = await whatsPending(query, who, (await services.settings.get(query)).time_zone);
        const parts = [
          p.waiting_for_approval.length ? `Waiting for approval:\n${p.waiting_for_approval.map((o) => `- ${o.po_number} ${o.supplier}, ${formatRs(o.total_rs)}`).join("\n")}` : "",
          p.deliveries_late.length ? `Late deliveries:\n${p.deliveries_late.map((o) => `- ${o.po_number} ${o.supplier}, expected ${o.expected_on}`).join("\n")}` : "",
          p.deliveries_due.length ? `Deliveries due:\n${p.deliveries_due.map((o) => `- ${o.po_number} ${o.supplier}, expected ${o.expected_on}`).join("\n")}` : "",
          p.shortage_claims.length ? `Shortage claims to make:\n${p.shortage_claims.map((c) => `- ${c.po_number} ${c.supplier}: ${c.what}, claim by ${c.claim_by}`).join("\n")}` : "",
          p.open_drafts.length ? `Drafts not submitted:\n${p.open_drafts.map((o) => `- ${o.po_number} ${o.supplier}, ${formatRs(o.total_rs)}`).join("\n")}` : "",
        ].filter(Boolean);
        return { content: [{ type: "text" as const, text: parts.join("\n\n") || "Nothing is waiting. All clear." }], structuredContent: p };
      }),
  );

  const anyAlreadyThere = (orders: { added: { qty: number; on_draft: number }[] }[]) => orders.some((o) => o.added.some((a) => a.on_draft > a.qty));

  server.registerTool(
    "add_to_order",
    {
      title: "Add items to an order",
      description:
        "Adds one or many items to the supplier's open DRAFT order (starts a new draft if there is none), in one call. Without a supplier, " +
        "each item goes to its preferred supplier, so one call can fill several suppliers' drafts. Adding an item already on the draft adds to its " +
        "quantity (the answer says so). Do NOT call it for items the person is adding on the REORDER FORM screen: they tap Add to order there, and a second add here would double the quantity. " +
        "All or nothing: if any line is wrong, nothing is added and the error lists every bad line. Nothing is sent to anyone: " +
        "the draft must be submitted (submit_order) and approved by a manager first.",
      inputSchema: z.object({
        items: z.array(z.object({ sku, qty })).min(1).max(MAX_LINES).describe(`The items, up to ${MAX_LINES}. Each sku once.`),
        supplier: supplierName.optional().describe("Order everything from this supplier. Leave it out to use each item's preferred supplier."),
      }),
      outputSchema: z.object({
        orders: z.array(z.object({ po_number: z.string(), supplier: z.string(), created: z.boolean(), added: z.array(z.object({ sku: z.string(), name: z.string(), qty: z.number(), on_draft: z.number(), unit_cost_rs: z.number() })), total_rs: z.number() })),
      }),
      annotations: write,
    },
    async (args) =>
      asCompany("add_to_order", async (query) => {
        const orders = await addToOrder(query, who, args.items, args.supplier);
        const text = orders
          .map((o) => {
            // A line that was already on the draft grows: say so, so a double add is seen at once.
            const items = o.added.map((a) => (a.on_draft > a.qty ? `${a.qty} x ${a.sku} (it was already on the draft: the draft now has ${a.on_draft})` : `${a.qty} x ${a.sku}`)).join(", ");
            return `${o.created ? "Started" : "Added to"} draft ${o.po_number} for ${o.supplier}: ${items}. Draft total ${formatRs(o.total_rs)}.`;
          })
          .join("\n") +
          (anyAlreadyThere(orders)
            ? "\nCheck with the person that they meant to add on top. If not, set the right quantity with update_order_line (before submit_order)."
            : "") +
          "\nIt is still a draft: submit it with submit_order when it is complete.";
        return { content: [{ type: "text" as const, text }], structuredContent: { orders } };
      }),
  );

  registerAppTool(
    server,
    "update_order_line",
    {
      _meta: { ui: { resourceUri: WIDGET_URI.orderCard } },
      title: "Change a line on a draft order",
      description: "Changes the quantity of one item on a DRAFT order, or removes it with qty 0. Only drafts can change; submitted and approved orders can't.",
      inputSchema: z.object({ po_number: poNumber, sku, qty: z.number().int().min(0).max(MAX_QTY).describe("The new quantity; 0 removes the line.") }),
      outputSchema: orderOut,
      annotations: { ...write, idempotentHint: true },
    },
    async (args) =>
      guarded("update_order_line", null, async () => {
        const { order, limit } = await inShop(async (query) => ({ order: await updateOrderLine(query, who, args.po_number, args.sku, args.qty), limit: (await services.settings.get(query)).approval_limit_rs }));
        return reply(await withNames(order, limit), args.qty === 0 ? `Removed ${args.sku.toUpperCase()}.` : `Changed ${args.sku.toUpperCase()} to ${args.qty}.`);
      }),
  );

  registerAppTool(
    server,
    "submit_order",
    {
      _meta: { ui: { resourceUri: WIDGET_URI.orderCard } },
      title: "Submit an order for approval",
      description:
        "Sends a DRAFT order to the manager or owner for approval (draft -> submitted). Anyone in the shop can submit. After this its lines can't " +
        "change. Orders above the shop's approval limit need the owner. Nothing goes to the supplier until it is approved.",
      inputSchema: z.object({ po_number: poNumber }),
      outputSchema: orderOut,
      annotations: write,
    },
    async (args) =>
      guarded("submit_order", null, async () => {
        const { order, limit, run } = await inShop(async (query) => ({
          order: await submitOrder(query, who, args.po_number),
          limit: (await services.settings.get(query)).approval_limit_rs,
          run: await orderRun(query, who, args.po_number),
        }));
        // The order's clock starts after the answer is sent: approval reminders while it waits.
        services.waitUntil(services.clock.start(run));
        const who2 = order.total_rs > limit ? "the owner (it is above the approval limit)" : "a manager or the owner";
        return reply(await withNames(order, limit), `Submitted. It now waits for ${who2} to approve.`);
      }),
  );

  registerAppTool(
    server,
    "approve_order",
    {
      _meta: { ui: { resourceUri: WIDGET_URI.orderCard } },
      title: "Approve a purchase order",
      description:
        "Managers and the owner only. Approves a SUBMITTED order (submitted -> approved), sets the expected delivery date from the supplier's lead time, " +
        "and returns a WhatsApp link that a person taps to send the order to the supplier. Above the shop's approval limit only the owner may approve. " +
        "It ALWAYS asks the user to confirm first (a form, or a confirmation_token plus the order number to type; the USER types it, never you). Staff get a 403 error.",
      inputSchema: z.object({ po_number: poNumber, ...confirmationInput }),
      outputSchema: orderOut.partial().extend(confirmationFields),
      annotations: { ...write, idempotentHint: true },
    },
    async (args, ctx) =>
      guarded("approve_order", null, async () => {
        const first = await inShop(async (query) => {
          const settings = await services.settings.get(query);
          return { order: await checkApproval(query, who, args.po_number, settings.approval_limit_rs), settings };
        });
        const o = first.order;
        const gate = await services.confirm.gate(ctx, "approve_order", args, {
          summary: `Approve ${o.po_number}: ${o.lines.length} line(s) from ${o.supplier}, total ${formatRs(o.total_rs)}.`,
          note: "This commits the shop to buying it.",
          word: o.po_number,
        });
        if (!gate.proceed) return gate.result as never;
        // Approved HERE, in the approver's own request: guard.ts read their role
        // from the database for this call, and approveOrder checks the status
        // and the limit again under the order's lock.
        const { order, limit, run } = await inShop(async (query) => {
          const s = await services.settings.get(query);
          return { order: await approveOrder(query, who, args.po_number, s.approval_limit_rs, s.time_zone), limit: s.approval_limit_rs, run: await orderRun(query, who, args.po_number) };
        });
        // The clock moves on to the delivery date.
        services.waitUntil(services.clock.changed(run.runId, "approved"));
        return reply(await withNames(order, limit), `Approved.`);
      }),
  );

  registerAppTool(
    server,
    "reject_order",
    {
      _meta: { ui: { resourceUri: WIDGET_URI.orderCard } },
      title: "Reject a purchase order",
      description: "Managers and the owner only. Rejects a SUBMITTED order with a reason (submitted -> rejected). Staff can then start a new draft. Staff get a 403 error.",
      inputSchema: z.object({ po_number: poNumber, reason: reason("Why, in a few words, so the person who made it knows what to change.") }),
      outputSchema: orderOut,
      annotations: { ...write, idempotentHint: true },
    },
    async (args) =>
      guarded("reject_order", null, async () => {
        const { order, limit, run } = await inShop(async (query) => ({
          order: await rejectOrder(query, who, args.po_number, args.reason),
          limit: (await services.settings.get(query)).approval_limit_rs,
          run: await orderRun(query, who, args.po_number),
        }));
        services.waitUntil(services.clock.changed(run.runId, "rejected"));
        return reply(await withNames(order, limit), "Rejected.");
      }),
  );

  registerAppTool(
    server,
    "cancel_order",
    {
      _meta: { ui: { resourceUri: WIDGET_URI.orderCard } },
      title: "Cancel a purchase order",
      description:
        "Managers and the owner only. Cancels an order that is still open (draft, submitted, approved or partly received). The record stays; " +
        "an open shortage claim stays open. If the order was already sent on WhatsApp, tell the user to tell the supplier too. " +
        "It ALWAYS asks the user to confirm first (a form, or a confirmation_token plus the order number to type; the USER types it). Staff get a 403 error.",
      inputSchema: z.object({ po_number: poNumber, reason: reason("Why it is cancelled (optional).").optional(), ...confirmationInput }),
      outputSchema: orderOut.partial().extend(confirmationFields),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async (args, ctx) =>
      guarded("cancel_order", null, async () => {
        const o = await inShop((query) => checkCancel(query, who, args.po_number));
        const gate = await services.confirm.gate(ctx, "cancel_order", args, {
          summary: `Cancel ${o.po_number} to ${o.supplier} (${o.status.replace("_", " ")}, ${formatRs(o.total_rs)}).`,
          word: o.po_number,
        });
        if (!gate.proceed) return gate.result as never;
        const { order, limit, run } = await inShop(async (query) => ({
          order: await cancelOrder(query, who, args.po_number, args.reason),
          limit: (await services.settings.get(query)).approval_limit_rs,
          run: await orderRun(query, who, args.po_number),
        }));
        // A cancelled order needs no more reminders: stop its clock.
        services.waitUntil(services.clock.stop(run.runId));
        const sent = o.status === "approved" || o.status === "partially_received";
        return reply(await withNames(order, limit), `Cancelled.${sent ? " It was approved, so it may have been sent: tell the supplier on WhatsApp too." : ""}`);
      }),
  );

  registerAppTool(
    server,
    "record_delivery",
    {
      _meta: { ui: { resourceUri: WIDGET_URI.orderCard } },
      title: "Record a delivery",
      description:
        "Records goods that arrived against an APPROVED order, many items in one call: good units received (they go on the shelf), damaged units " +
        "and units missing from the delivery (short). Short or damaged units open a shortage claim with the last day to claim from the supplier " +
        "(their return window). Items left out are still expected later. All or nothing: if any line is wrong, nothing is saved and every bad line is listed.",
      inputSchema: z.object({
        po_number: poNumber,
        lines: z
          .array(
            z.object({
              sku,
              received: z.number().int().min(0).max(MAX_QTY).describe("Good units put on the shelf."),
              damaged: z.number().int().min(0).max(MAX_QTY).optional().describe("Arrived but unusable (torn bag, leaking tin)."),
              short: z.number().int().min(0).max(MAX_QTY).optional().describe("On the order but missing from the delivery."),
            }),
          )
          .min(1)
          .max(MAX_LINES),
        note: z.string().max(500).optional().describe("Anything worth keeping, like the delivery note number."),
      }),
      outputSchema: z.object({
        ...orderFields,
        delivery_id: z.number(),
        shortage_claim: z.object({ units_short: z.number(), units_damaged: z.number(), claim_by: z.string(), return_terms: z.string() }).optional(),
      }),
      annotations: write,
    },
    async (args) =>
      guarded("record_delivery", null, async () => {
        const { result, limit, run } = await inShop(async (query) => {
          const s = await services.settings.get(query);
          return { result: await recordDelivery(query, who, args.po_number, args.lines, args.note ?? "", s.time_zone), limit: s.approval_limit_rs, run: await orderRun(query, who, args.po_number) };
        });
        // Received in full: the clock ends. Partly: it keeps watching for the rest.
        services.waitUntil(services.clock.changed(run.runId, "delivery"));
        const order = await withNames(result.order, limit);
        const claim = result.shortage_claim;
        const headline =
          `Delivery saved for ${normalizePo(args.po_number)}.` +
          (claim
            ? ` Shortage claim opened: ${claim.units_short} short, ${claim.units_damaged} damaged. Claim from ${order.supplier} by ${claim.claim_by}.${claim.return_terms ? ` Their terms: ${claim.return_terms}` : ""}`
            : "");
        return { content: [{ type: "text" as const, text: orderText(order, headline) }], structuredContent: { ...order, delivery_id: result.delivery_id, ...(claim ? { shortage_claim: claim } : {}) } };
      }),
  );
}
