import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { poNumber, supplierName } from "./inputs";

// ---------------------------------------------------------------------------
// PROMPTS (PLAN.md 2.6): ready-made questions staff pick from the chat app's
// menu, instead of typing the same request every day. Roman Urdu titles (what
// the shop says), simple English inside (what the model follows best). Each
// one asks the model to answer in the language the person uses.
//
// A prompt only writes the first message of a chat; it runs nothing. The tools
// still check who may do what. Arguments are the person's own words and go
// into their own message, never into a tool call unread.
//
// ChatGPT doesn't show prompts: there, the same requests work typed by hand,
// and whats_pending, show_stock and suggest_reorder give the same answers.
// ---------------------------------------------------------------------------

const user = (text: string) => ({ messages: [{ role: "user" as const, content: { type: "text" as const, text } }] });
const LANGUAGE = "Answer in short, simple sentences, in the language I write in (Roman Urdu or English).";

export const PROMPT_NAMES = ["subah-ka-stock-check", "weekly-reorder", "delivery-check", "closing-time-sales"] as const;

export function registerPrompts(server: McpServer): void {
  server.registerPrompt(
    "subah-ka-stock-check",
    {
      title: "Subah ka stock check (morning check)",
      description: "What is out or running low, and what is waiting for someone today.",
    },
    () =>
      user(
        "Morning stock check. First show what is out or low (show_stock with filter low). Then tell me what is waiting today: orders to approve, " +
          `deliveries due or late, and shortage claims with their last day (whats_pending). End with the one thing to do first. ${LANGUAGE}`,
      ),
  );

  server.registerPrompt(
    "weekly-reorder",
    {
      title: "Hafte ka order (weekly reorder)",
      description: "What to order this week, as a form you can change before anything is added.",
      argsSchema: z.object({ supplier: supplierName.optional().describe("Only this supplier (leave empty for all).") }),
    },
    ({ supplier }) =>
      user(
        `Weekly reorder${supplier ? ` for ${supplier}` : ""}. Show what to order now (suggest_reorder${supplier ? ` with supplier "${supplier}"` : ""}). ` +
          `Do NOT add anything to an order until I say which items and how many. Then add them in one add_to_order call and show the draft. ${LANGUAGE}`,
      ),
  );

  server.registerPrompt(
    "delivery-check",
    {
      title: "Maal aaya (delivery check)",
      description: "Check a delivery against its order and record what arrived, was damaged or was short, in one go.",
      argsSchema: z.object({ po_number: poNumber.optional().describe("The order the delivery is for, like PO-0007 (leave empty to pick one).") }),
    },
    ({ po_number }) =>
      user(
        (po_number ? `A delivery came for ${po_number}. Show the order (get_purchase_order).` : "A delivery came. Show the orders that are due or late (whats_pending) and ask me which one.") +
          " Then ask me, line by line, how many arrived good, how many damaged and how many short. Record it all in ONE record_delivery call. " +
          `If anything is short or damaged, tell me the last day to claim from the supplier and their return terms. ${LANGUAGE}`,
      ),
  );

  server.registerPrompt(
    "closing-time-sales",
    {
      title: "Aaj ki sales (closing time)",
      description: "Record the whole day's sales in one message, all or nothing.",
      argsSchema: z.object({ sales: z.string().max(2000).optional().describe("Today's sales as you would write them, e.g. '5 bag chawal 25kg, 3 tin ghee'.") }),
    },
    ({ sales }) =>
      user(
        (sales ? `Today's sales: ${sales}\n` : "I will list today's sales.\n") +
          "Find the sku of each item (find_products). If an item could match more than one product, ask me. Then record ALL lines in ONE " +
          "record_stock_out call. If it is refused, show me every line that is wrong and the stock there is, and save nothing until I fix them. " +
          LANGUAGE,
      ),
  );
}
