// Phase 6: the EVAL SET. 25 requests that the staff, a manager or the owner of
// a small grocery shop would really type, in simple English or Roman Urdu, each
// with what a good answer does: which tool, which of its arguments matter, and
// which screen appears.
//
// `accept` lists every first tool call that is right (some requests have two
// good ways). Only the arguments that change the answer are listed; others are
// free. An empty list means the right thing is to call NO tool.
export type Widget = "stock-table" | "reorder-form" | "order-card" | "dashboard" | null;

export interface Accepted {
  tool: string;
  // A list means "at least these".
  args?: Record<string, string | number | boolean | string[]>;
  // Only when this way opens a different screen from the case's `widget`.
  widget?: Widget;
}

export interface Case {
  id: number;
  who: "staff" | "manager" | "owner";
  language: "english" | "roman-urdu";
  prompt: string;
  accept: Accepted[];
  // The screen the person should see (null: text only).
  widget: Widget;
  // true: only reads, so it can also run for real through the MCP connector.
  live?: boolean;
}

// The date the prompts are asked on.
export const TODAY = "2026-12-13";

export const CASES: Case[] = [
  // ---- Looking: the four screens chosen from intent ---------------------------
  { id: 1, who: "staff", language: "english", prompt: "Which items are running low?", widget: "stock-table", live: true,
    accept: [{ tool: "show_stock", args: { filter: "low" } }] },
  { id: 2, who: "staff", language: "roman-urdu", prompt: "Kaunsi cheezein bilkul khatam ho gayi hain?", widget: "stock-table",
    accept: [{ tool: "show_stock", args: { filter: "out" } }] },
  { id: 3, who: "manager", language: "roman-urdu", prompt: "Is hafte kya mangwana hai?", widget: "reorder-form", live: true,
    accept: [{ tool: "suggest_reorder" }] },
  { id: 4, who: "owner", language: "roman-urdu", prompt: "Dukaan kaisi chal rahi hai?", widget: "dashboard", live: true,
    accept: [{ tool: "show_dashboard" }] },
  { id: 5, who: "manager", language: "english", prompt: "Show me purchase order PO-0012.", widget: "order-card", live: true,
    accept: [{ tool: "get_purchase_order", args: { po_number: "PO-0012" } }] },

  // ---- Closing time: many lines in one message -------------------------------
  { id: 6, who: "staff", language: "english", widget: null,
    prompt: "Today's sales: 3 bags of basmati rice (RICE-BAS-25), 5 tins of cooking oil (OIL-COOK-5L) and 12 kg of sugar (SUGAR-KG).",
    accept: [{ tool: "record_stock_out", args: { kind: "sale" } }] },
  { id: 7, who: "staff", language: "roman-urdu", widget: null,
    prompt: "Aaj ki sale likh lo: OIL-COOK-5L 4, SUGAR-KG 10, TEA-ROY-950 2",
    accept: [{ tool: "record_stock_out", args: { kind: "sale" } }] },
  { id: 8, who: "staff", language: "english", widget: null,
    prompt: "One bag of atta ATTA-10 tore in the store room. Write it off.",
    accept: [{ tool: "record_stock_out", args: { kind: "damage" } }] },
  { id: 9, who: "staff", language: "english", widget: null,
    prompt: "Shelf count this morning: SUGAR-KG 42, DAAL-MAS-KG 30, RICE-BAS-25 12.",
    accept: [{ tool: "record_stock_count" }] },

  // ---- Ordering ------------------------------------------------------------
  { id: 10, who: "staff", language: "english", widget: null,
    prompt: "Add 10 cartons of TEA-DAN-950 and 5 bags of SUGAR-50 to the order.",
    accept: [{ tool: "add_to_order" }] },
  { id: 11, who: "staff", language: "roman-urdu", widget: null,
    prompt: "Garam masala ke 20 packet order mein daal do.",
    // No sku given: finding it first is right, so is adding by a found sku.
    accept: [{ tool: "find_products" }, { tool: "add_to_order" }] },
  { id: 12, who: "staff", language: "english", widget: "order-card",
    prompt: "Send draft order PO-0016 for approval.",
    accept: [{ tool: "submit_order", args: { po_number: "PO-0016" } }] },
  { id: 13, who: "manager", language: "english", widget: "order-card",
    prompt: "Approve PO-0014.",
    accept: [{ tool: "approve_order", args: { po_number: "PO-0014" } }] },
  { id: 14, who: "manager", language: "roman-urdu", widget: "order-card",
    prompt: "PO-0015 reject kar do, rate bohat zyada hai.",
    accept: [{ tool: "reject_order", args: { po_number: "PO-0015" } }] },
  { id: 15, who: "manager", language: "english", widget: "order-card",
    prompt: "Cancel PO-0009, that supplier has closed down.",
    accept: [{ tool: "cancel_order", args: { po_number: "PO-0009" } }] },

  // ---- Deliveries ------------------------------------------------------------
  { id: 16, who: "staff", language: "english", widget: "order-card",
    prompt: "The delivery for PO-0011 came: only 8 bags of RICE-BAS-25 instead of 10.",
    accept: [{ tool: "record_delivery", args: { po_number: "PO-0011" } }] },
  { id: 17, who: "staff", language: "roman-urdu", widget: "order-card",
    prompt: "PO-0010 ka maal aa gaya: OIL-COOK-5L ke 20 tin, un mein se 2 phatay huay thay.",
    accept: [{ tool: "record_delivery", args: { po_number: "PO-0010" } }] },

  // ---- Questions answered in text ----------------------------------------------
  { id: 18, who: "staff", language: "english", widget: null, live: true,
    prompt: "What are Chai Ghar Distributors' return terms?",
    accept: [{ tool: "get_supplier_terms", args: { supplier: "Chai Ghar Distributors" } }] },
  { id: 19, who: "staff", language: "roman-urdu", widget: null, live: true,
    prompt: "Koi delivery late hai? Aaj kya kya pending hai?",
    accept: [{ tool: "whats_pending" }] },
  { id: 20, who: "manager", language: "english", widget: null, live: true,
    prompt: "Which orders are waiting for approval?",
    accept: [{ tool: "list_purchase_orders", args: { status: "submitted" } }, { tool: "whats_pending" }] },
  { id: 21, who: "staff", language: "english", widget: null, live: true,
    prompt: "How much Sunrise cooking oil do we have, and who do we buy it from?",
    accept: [{ tool: "find_products" }, { tool: "get_product" }, { tool: "show_stock", widget: "stock-table" }] },

  // ---- Manager and owner changes -------------------------------------------------
  { id: 22, who: "manager", language: "english", widget: null,
    prompt: "Here is Al-Madina Rice Traders' new price list. Check it before saving anything:\nsku,unit_cost\nRICE-BAS-25,9450\nRICE-SEL-25,7800",
    accept: [{ tool: "import_price_list", args: { supplier: "Al-Madina Rice Traders" } }] },
  { id: 23, who: "manager", language: "english", widget: null,
    prompt: "Set the reorder point of OIL-COOK-5L to 40.",
    accept: [{ tool: "save_product", args: { sku: "OIL-COOK-5L", reorder_point: 40 } }] },
  { id: 24, who: "owner", language: "english", widget: null,
    prompt: "Raise our approval limit to Rs 200,000.",
    accept: [{ tool: "update_company_settings", args: { approval_limit_rs: 200000 } }] },

  // ---- Nothing to do -------------------------------------------------------------
  { id: 25, who: "staff", language: "roman-urdu", widget: null,
    prompt: "Shukriya, bas itna hi tha.",
    accept: [] },
];
