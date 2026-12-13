import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { notFound, ToolProblem, type Db, type Query } from "./db";
import { DRAFT_PRODUCTS_SQL, FIND_CUSTOMER_SQL, FIND_ORDER_PRODUCTS_SQL, orderFromDraft } from "./orders";
import { wakeEvents } from "./event-tools";
import type { Services } from "./server";
import type { TenantContext } from "./tenant";
import type { ToolHelpers } from "./tool-helpers";
import { confirmationFields, confirmationInput } from "./confirm";
import { DRAFT_TTL_MS, MAX_DRAFT_LINES, MAX_QUANTITY, type DraftState, type EditResult } from "./draft-rules";

// Step 11's four tools: an order built over several messages.
//
// The draft lives in the caller's own UserState object (services.userState,
// already bound to the verified company and user). No tool takes a draft id,
// a user id or a company id: there is exactly one draft per user per company,
// so there is nothing to point at someone else's.

const dbId = z.number().int().positive().max(1_000_000_000);
const money = z.number();
const orderLine = z.object({ product_id: z.number(), product: z.string(), quantity: z.number(), unit_price: money, line_total: money });

// Fields that may be missing are optional, not "nullable": ChatGPT refused to
// load tools whose JSON Schema had type lists like ["string","null"].
const draftShape = z.object({
  customer_id: z.number().optional(),
  customer: z.string().optional(),
  lines: z.array(orderLine),
  total: money,
  currency: z.string(),
  ready: z.boolean().describe("true when there is a customer and at least one line, so it can be submitted"),
  submitting: z.boolean().describe("true when a submit has started and its result is not known yet"),
  expires_at: z.string().optional(),
  last_order_id: z.string().optional().describe("The order the last submitted draft became"),
});
type DraftView = z.infer<typeof draftShape>;

const round2 = (n: number) => Math.round(n * 100) / 100;

const PROBLEMS: Record<Extract<EditResult, { ok: false }>["problem"], string> = {
  submitting:
    "Nothing was changed: this draft is being submitted and its result is not known yet. Call submit_draft to finish it (it never creates a second order), or clear_draft to throw it away.",
  too_many_lines: `Nothing was added: a draft holds at most ${MAX_DRAFT_LINES} different products. Submit this one, then start another.`,
  quantity_too_large: `Nothing was added: one product's quantity can be at most ${MAX_QUANTITY} in an order.`,
  not_in_draft: "Nothing was changed: that product is not in the draft. Call view_draft to see what is.",
};

const NOT_UPDATED = "The draft could not be updated right now. Call view_draft to see what is in it before trying again.";
const OUTCOME_UNKNOWN =
  "It is not known whether the order was saved. Call submit_draft again: it never creates a second order from the same draft.";

// The draft holds ids only. Names and prices are read now, so they are the
// company's current ones (the price is fixed when the order is submitted).
export async function describeDraft(query: Query, orgId: string, currency: string, state: DraftState): Promise<DraftView> {
  const { draft, lastSubmitted } = state;
  const ids = draft?.lines.map((l) => l.productId) ?? [];
  const products = new Map((ids.length ? await query(DRAFT_PRODUCTS_SQL, [orgId, ids]) : []).map((p) => [Number(p.id), p]));
  const [customer] = draft?.customerId ? await query(FIND_CUSTOMER_SQL, [orgId, draft.customerId]) : [];
  const lines = (draft?.lines ?? []).map((l) => {
    const product = products.get(l.productId);
    const price = Number(product?.list_price ?? 0);
    return {
      product_id: l.productId,
      product: product ? String(product.name) : "(no longer in the catalog)",
      quantity: l.quantity,
      unit_price: price,
      line_total: round2(price * l.quantity),
    };
  });
  return {
    ...(draft?.customerId ? { customer_id: draft.customerId, customer: customer ? String(customer.name) : "(no longer a customer)" } : {}),
    lines,
    total: round2(lines.reduce((sum, l) => sum + l.line_total, 0)),
    currency,
    ready: Boolean(draft?.customerId) && lines.length > 0,
    submitting: draft?.submitting ?? false,
    ...(draft ? { expires_at: new Date(draft.updatedAt + DRAFT_TTL_MS).toISOString() } : {}),
    ...(lastSubmitted ? { last_order_id: lastSubmitted.orderId } : {}),
  };
}

function draftText(view: DraftView): string {
  if (view.lines.length === 0 && view.customer_id === undefined) {
    return `The draft is empty.${view.last_order_id ? ` The last draft was saved as order ${view.last_order_id}.` : ""}`;
  }
  const customer = view.customer_id === undefined ? "Customer: not chosen yet" : `Customer: ${view.customer} (#${view.customer_id})`;
  const lines = view.lines.length
    ? view.lines.map((l) => `- ${l.product} (#${l.product_id}) x ${l.quantity} at ${l.unit_price} = ${l.line_total}`).join("\n")
    : "(no products yet)";
  const status = view.submitting
    ? "A submit has started and its result is not known: call submit_draft to finish it."
    : view.ready
      ? "Ready. Not an order yet: show it to the user and call submit_draft after they agree."
      : "Not ready to submit yet.";
  return `DRAFT (not saved as an order)\n${customer}\n${lines}\nTotal at today's prices: ${view.total} ${view.currency}\n${status}`;
}

export function registerDraftTools(
  server: McpServer,
  db: Db,
  who: TenantContext,
  services: Services,
  helpers: ToolHelpers,
  today: () => Date,
): void {
  const { guarded, logger } = helpers;
  const { userState } = services;

  // The current draft as the model should see it.
  async function currentDraft() {
    const state = await userState.getDraft();
    const view = await db.forTenant(who.orgId, async (query) => {
      const { currency } = await services.settings.get(query);
      return describeDraft(query, who.orgId, currency, state);
    });
    return view;
  }
  const reply = (view: DraftView, note = "") => ({
    content: [{ type: "text" as const, text: note + draftText(view) }],
    structuredContent: { ...view },
  });

  server.registerTool(
    "add_to_draft",
    {
      title: "Add to the draft order",
      description:
        "Builds an order over several messages: adds products to the signed-in user's DRAFT order and sets its customer. " +
        "Nothing is saved as an order until submit_draft. Give customer_id, lines, or both; quantities are ADDED to what is already there, " +
        "so do not repeat a line that was added before (check with view_draft). Get ids from find_customers_and_products. " +
        "Use this when the user is collecting an order step by step; use create_order only when they give the whole order at once. " +
        "To remove a product use clear_draft with product_id. A draft left untouched for 24 hours is deleted.",
      inputSchema: z
        .object({
          customer_id: dbId.optional().describe("The customer who is buying. From find_customers_and_products. Replaces the draft's customer."),
          lines: z
            .array(
              z.object({
                product_id: dbId.describe("The product. From find_customers_and_products."),
                quantity: z.number().int().min(1).max(MAX_QUANTITY).describe("How many MORE units to add."),
              }),
            )
            .min(1)
            .max(MAX_DRAFT_LINES)
            .optional()
            .describe("Products to add to the draft."),
        })
        .refine((v) => v.customer_id !== undefined || v.lines !== undefined, { message: "Give customer_id, lines, or both." }),
      outputSchema: draftShape,
      // It changes the draft but removes nothing; calling it twice adds twice.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ customer_id, lines = [] }) =>
      guarded("add_to_draft", NOT_UPDATED, async () => {
        // Check the ids first: only this company's customers and products can
        // be put in a draft. A foreign id looks exactly like a missing one.
        await db.forTenant(who.orgId, async (query) => {
          if (customer_id !== undefined) {
            const [customer] = await query(FIND_CUSTOMER_SQL, [who.orgId, customer_id]);
            if (!customer) throw notFound("customer", customer_id);
          }
          if (lines.length) {
            const ids = lines.map((l) => l.product_id);
            const found = new Set((await query(FIND_ORDER_PRODUCTS_SQL, [who.orgId, ids])).map((r) => Number(r.id)));
            const missing = ids.find((id) => !found.has(id));
            if (missing !== undefined) throw notFound("product", missing);
          }
        });
        const result = await userState.addToDraft({
          customerId: customer_id,
          lines: lines.map((l) => ({ productId: l.product_id, quantity: l.quantity })),
        });
        if (!result.ok) throw new ToolProblem(PROBLEMS[result.problem]);
        return reply(await currentDraft(), "Added.\n");
      }),
  );

  server.registerTool(
    "view_draft",
    {
      title: "Show the draft order",
      description:
        "Shows the signed-in user's draft order: customer, products, quantities, today's prices, total and when it expires. " +
        "Changes nothing. Use it when the user asks what is in the draft, and before submit_draft so they can check it.",
      inputSchema: z.object({}),
      outputSchema: draftShape,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async () => guarded("view_draft", "The draft could not be read right now. Please try again in a moment.", async () => reply(await currentDraft())),
  );

  server.registerTool(
    "clear_draft",
    {
      title: "Clear the draft order",
      description:
        "Throws away the signed-in user's draft order, or removes ONE product from it when product_id is given. " +
        "Saved orders are never touched. Clearing the WHOLE draft always asks the user to confirm first (a form, or a confirmation_token plus the word to type; " +
        "the USER types it, never you). Removing one product needs no confirmation.",
      inputSchema: z.object({ product_id: dbId.optional().describe("Remove only this product. Leave out to clear the whole draft."), ...confirmationInput }),
      outputSchema: draftShape.partial().extend(confirmationFields),
      // It deletes draft content (destructive); clearing twice changes nothing more.
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async (args, ctx) =>
      guarded("clear_draft", NOT_UPDATED, async () => {
        const { product_id } = args;
        if (product_id === undefined) {
          const draft = await currentDraft();
          const gate = await services.confirm.gate(ctx, "clear_draft", args, {
            summary: `This will throw away your whole draft order (${draft.lines.length} line${draft.lines.length === 1 ? "" : "s"}, total ${draft.total} ${draft.currency}).`,
            word: "CLEAR",
          });
          if (!gate.proceed) return gate.result as never;
        }
        if (product_id !== undefined) {
          const result = await userState.removeLine(product_id);
          if (!result.ok) throw new ToolProblem(PROBLEMS[result.problem]);
          return reply(await currentDraft(), "Removed that product.\n");
        }
        const { had, wasSubmitting } = await userState.clearDraft();
        const note = !had
          ? "There was no draft to clear. "
          : wasSubmitting
            ? "Draft cleared. A submit had started, so check list_orders to see whether that order was saved. "
            : "Draft cleared. ";
        return reply(await currentDraft(), note);
      }),
  );

  server.registerTool(
    "submit_draft",
    {
      title: "Submit the draft order",
      description:
        "Saves the signed-in user's draft as a REAL sales order, charged at today's list prices, and then empties the draft. " +
        "Show the draft with view_draft and get the user's yes before calling. " +
        "Safe to call again after an error or a lost reply: one draft can become only one order. " +
        "The company has a daily limit on new orders.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        order_id: z.string(),
        order_date: z.string(),
        customer_id: z.number(),
        customer: z.string(),
        lines: z.array(orderLine.extend({ line_no: z.number() })),
        total: money,
        currency: z.string(),
        already_saved: z.boolean().describe("true when this draft had already become this order"),
      }),
      // It adds an order and never changes an existing one; a repeat adds nothing.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async () =>
      guarded("submit_draft", OUTCOME_UNKNOWN, async () => {
        const start = await userState.beginSubmit();
        if (start.kind === "empty") {
          throw new ToolProblem(
            start.lastSubmitted
              ? `There is no draft to submit. Your last draft was already saved as order ${start.lastSubmitted.orderId}: show it with get_order and do not enter it again.`
              : "There is no draft to submit. Add a customer and products with add_to_draft first.",
          );
        }
        if (start.kind === "incomplete") {
          throw new ToolProblem(
            start.missing === "customer"
              ? "The draft has no customer yet. Set one with add_to_draft (customer_id), then submit."
              : "The draft has no products yet. Add some with add_to_draft, then submit.",
          );
        }

        const { draft } = start;
        let saved;
        try {
          saved = await db.forTenant(who.orgId, async (query) => {
            const { currency } = await services.settings.get(query);
            const result = await orderFromDraft(query, who.orgId, who.userId, {
              draftId: draft.id,
              customerId: draft.customerId!, // beginSubmit checked it
              orderDate: today().toISOString().slice(0, 10),
              lines: draft.lines,
            });
            return { ...result, currency };
          });
        } catch (error) {
          // A ToolProblem is a clear NO: the transaction was rolled back, so
          // the user may change the draft. Anything else (a dropped connection,
          // a timeout) may have happened AFTER the order was saved: the draft
          // stays sealed with the same id, and submitting again settles it.
          if (!(error instanceof ToolProblem)) throw error;
          await userState.releaseSubmit(draft.id);
          throw new ToolProblem(`${error.message} The draft was kept.`);
        }

        const { order, alreadySaved, currency } = saved;
        // The order is in the database: only NOW is the draft removed.
        let note = "";
        try {
          await userState.finishSubmit(draft.id, order.order_id);
        } catch {
          note = "\nThe draft could not be emptied yet; calling submit_draft again returns this same order.";
        }
        const text =
          `${alreadySaved ? "This draft was already saved as" : "Created"} ${order.order_id} on ${order.order_date} for ${order.customer} (#${order.customer_id}):\n` +
          order.lines.map((l) => `${l.line_no}. ${l.product} x ${l.quantity} at ${l.unit_price} = ${l.line_total}`).join("\n") +
          `\nTotal: ${order.total} ${currency}.${note}`;
        // Step 15: committed: wake the event delivery (a repeat of an already saved draft made no new event).
        if (!alreadySaved) await wakeEvents(services.events, who, logger("submit_draft"));
        return { content: [{ type: "text" as const, text }], structuredContent: { ...order, currency, already_saved: alreadySaved } };
      }),
  );
}
