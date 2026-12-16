// Sample tool results for the preview page (made-up data in the style of the
// Noor Traders (demo) seed; no real shop's rows). Every scenario is a state a
// widget must handle: normal, empty, error, hostile text, the staff view.
// test/widgets.test.ts checks every sample here against the server's own Zod
// output schemas, so the preview can't show a shape the server never sends.
import type { AddedResult, ConfirmationAsk, DashboardResult, Order, ReorderResult, StockLine, StockResult } from "../src/shared/types";

type Result = { content: { type: "text"; text: string }[]; structuredContent?: Record<string, unknown>; isError?: boolean };
const text = (t: string): Result["content"] => [{ type: "text", text: t }];
export const failure = (t: string): Result => ({ content: text(t), isError: true });
export const ok = (structuredContent: object, t = "(text answer)"): Result => ({ content: text(t), structuredContent: structuredContent as Record<string, unknown> });

// A hostile name: if the page ever rendered text as HTML, this would run.
export const XSS = '<img src=x onerror="document.title=\'HACKED\'"><b>Evil Supplier</b>';

const line = (sku: string, name: string, unit: string, on_hand: number, perDay: number, status: StockLine["status"], extra: Partial<StockLine> = {}): StockLine => ({
  sku,
  name,
  category: "Grocery",
  unit,
  on_hand,
  on_order: 0,
  in_draft: 0,
  reorder_point: 10,
  avg_daily_sales: perDay,
  ...(perDay > 0 ? { days_of_cover: Math.round((on_hand / perDay) * 10) / 10 } : {}),
  status,
  supplier: "Punjab Oil Mills (demo)",
  ...extra,
});

const ALL: StockLine[] = [
  line("MASALA-GAR-100", "Garam Masala 100 g", "piece", 0, 2, "out", { supplier: "Masala House", in_draft: 24 }),
  line("OIL-COOK-5L", "Sunrise Cooking Oil 5 L tin", "piece", 18, 12, "low", { reorder_point: 30, on_order: 60 }),
  line("SUGAR-50", "Sugar 50 kg", "bag", 3, 1.2, "low", { supplier: "Sheereen Sugar Agency" }),
  line("ATTA-20", "Chakki Atta 20 kg", "bag", 14, 6, "low", { supplier: "Ravi Flour Mills", reorder_point: 15 }),
  line("TEA-ROY-950", "Royal Leaf Tea 950 g", "piece", 180, 0.4, "slow", { supplier: "Chai Ghar Distributors" }),
  line("SALT-PINK-800", "Pink Salt 800 g", "piece", 40, 0, "slow", { supplier: "Khewra Salt Works (demo)" }),
  ...Array.from({ length: 14 }, (_, i) => line(`RICE-${i + 1}`, `Basmati Rice ${i + 1} kg`, "bag", 30 + i * 4, 2 + (i % 3), "ok", { supplier: "Al-Madina Rice Traders" })),
];
const counts = { products: 62, out: 1, low: 3, slow: 2, ok: 56 };
const stockPage = (items: StockLine[], total: number): StockResult => ({ counts, total, items });

export const stock = {
  normal: stockPage(ALL.slice(0, 12), 62),
  more: stockPage(ALL.slice(12), 62),
  low: stockPage(ALL.filter((l) => l.status === "low" || l.status === "out"), 4),
  out: stockPage(ALL.filter((l) => l.status === "out"), 1),
  slow: stockPage(ALL.filter((l) => l.status === "slow"), 2),
  empty: { counts: { products: 0, out: 0, low: 0, slow: 0, ok: 0 }, total: 0, items: [] } satisfies StockResult,
  xss: stockPage([line("XSS-1", XSS, "piece", 2, 1, "low")], 1),
};

export const reorder: Record<"normal" | "nothing" | "xss", ReorderResult> = {
  normal: {
    reorder: [
      { sku: "OIL-COOK-5L", name: "Sunrise Cooking Oil 5 L tin", unit: "piece", status: "low", on_hand: 18, on_order: 0, in_draft: 0, avg_daily_sales: 12, days_of_cover: 1.5, suggested_qty: 210, pack_size: 1, unit_cost_rs: 2950, estimated_cost_rs: 619_500, supplier: "Punjab Oil Mills (demo)", why: "1.5 days left, supplier needs 3 days" },
      { sku: "OIL-COOK-1L", name: "Sunrise Cooking Oil 1 L pouch", unit: "piece", status: "low", on_hand: 40, on_order: 0, in_draft: 0, avg_daily_sales: 20, days_of_cover: 2, suggested_qty: 360, pack_size: 12, unit_cost_rs: 590, estimated_cost_rs: 212_400, supplier: "Punjab Oil Mills (demo)", why: "2 days left, packs of 12" },
      { sku: "SUGAR-50", name: "Sugar 50 kg", unit: "bag", status: "low", on_hand: 3, on_order: 0, in_draft: 0, avg_daily_sales: 1.2, days_of_cover: 2.5, suggested_qty: 20, pack_size: 1, unit_cost_rs: 7200, estimated_cost_rs: 144_000, supplier: "Sheereen Sugar Agency", why: "below reorder point" },
      { sku: "CUMIN-200", name: "White Cumin 200 g", unit: "piece", status: "out", on_hand: 0, on_order: 0, in_draft: 0, avg_daily_sales: 0.5, suggested_qty: 12, pack_size: 1, why: "out of stock, no supplier price yet" },
      { sku: "MASALA-GAR-100", name: "Garam Masala 100 g", unit: "piece", status: "out", on_hand: 0, on_order: 0, in_draft: 24, avg_daily_sales: 2, suggested_qty: 0, pack_size: 1, unit_cost_rs: 160, estimated_cost_rs: 0, supplier: "Masala House", why: "24 in a draft order that is NOT sent yet: submit it, because nothing is ordered until then" },
    ],
    slow: [
      { sku: "TEA-ROY-950", name: "Royal Leaf Tea 950 g", unit: "piece", on_hand: 180, days_of_cover: 450, advice: "About 450 days of stock: don't reorder." },
      { sku: "SALT-PINK-800", name: "Pink Salt 800 g", unit: "piece", on_hand: 40, advice: "No sales in 4 weeks: don't reorder." },
    ],
    estimated_total_rs: 975_900,
  },
  nothing: { reorder: [], slow: [], estimated_total_rs: 0 },
  xss: {
    reorder: [{ sku: "XSS-1", name: XSS, unit: "piece", status: "low", on_hand: 1, on_order: 0, in_draft: 0, avg_daily_sales: 1, days_of_cover: 1, suggested_qty: 5, pack_size: 1, unit_cost_rs: 100, estimated_cost_rs: 500, supplier: XSS, why: XSS }],
    slow: [],
    estimated_total_rs: 500,
  },
};

export const added: AddedResult = {
  orders: [
    { po_number: "PO-0014", supplier: "Punjab Oil Mills (demo)", created: true, added: [{ sku: "OIL-COOK-5L", name: "Sunrise Cooking Oil 5 L tin", qty: 210, on_draft: 210, unit_cost_rs: 2950 }, { sku: "OIL-COOK-1L", name: "Sunrise Cooking Oil 1 L pouch", qty: 360, on_draft: 360, unit_cost_rs: 590 }], total_rs: 831_900 },
    { po_number: "PO-0009", supplier: "Sheereen Sugar Agency", created: false, added: [{ sku: "SUGAR-50", name: "Sugar 50 kg", qty: 20, on_draft: 20, unit_cost_rs: 7200 }], total_rs: 158_400 },
  ],
};

const NONE = { approve: false, reject: false, cancel: false, change_lines: false, record_delivery: false };
const base: Order = {
  po_number: "PO-0012",
  order_status: "submitted",
  supplier: "Chai Ghar Distributors",
  supplier_whatsapp: "+923000000003",
  note: "",
  total_rs: 153_400,
  lines: [
    { sku: "TEA-DAN-950", name: "Karak Danedar Tea 950 g", unit: "piece", qty_ordered: 60, unit_cost_rs: 1650, line_total_rs: 99_000, received: 0, damaged: 0, short: 0 },
    { sku: "TEA-DAN-475", name: "Karak Danedar Tea 475 g", unit: "piece", qty_ordered: 64, unit_cost_rs: 850, line_total_rs: 54_400, received: 0, damaged: 0, short: 0 },
  ],
  timeline: [
    { step: "created", at: "2026-12-12T06:10:00.000Z", by: "Bilal" },
    { step: "submitted", at: "2026-12-12T06:15:00.000Z", by: "Bilal" },
  ],
  you_can: { ...NONE, approve: true, reject: true, cancel: true },
};
const approvedOrder: Order = {
  ...base,
  order_status: "approved",
  expected_on: "2026-12-16",
  timeline: [...base.timeline, { step: "approved", at: "2026-12-13T05:00:00.000Z", by: "you" }],
  whatsapp_link: "https://wa.me/923000000003?text=Assalam-o-Alaikum%2C%20order%20PO-0012%20from%20Noor%20Traders%20(demo)",
  you_can: { ...NONE, cancel: true, record_delivery: true },
};

export const orders = {
  // A manager (or the owner) looking at an order waiting for approval.
  manager: base,
  // The same order seen by staff: no buttons, a waiting line.
  staff: { ...base, you_can: NONE } satisfies Order,
  // A manager, but the order is above the approval limit: reject only.
  overLimit: { ...base, you_can: { ...NONE, reject: true, cancel: true } } satisfies Order,
  approved: approvedOrder,
  rejected: { ...base, order_status: "rejected", timeline: [...base.timeline, { step: "rejected", at: "2026-12-13T05:00:00.000Z", by: "you", reason: "Tea is overstocked, order half." }], you_can: NONE } satisfies Order,
  // record_delivery's answer: 8 of 10 bags arrived, a claim is open.
  short: {
    ...base,
    po_number: "PO-0010",
    supplier: "Al-Madina Rice Traders",
    order_status: "partially_received",
    expected_on: "2026-12-10",
    total_rs: 95_000,
    lines: [{ sku: "RICE-BAS-25", name: "Basmati Rice Super Kernel 25 kg", unit: "bag", qty_ordered: 10, unit_cost_rs: 9500, line_total_rs: 95_000, received: 8, damaged: 0, short: 2 }],
    timeline: [
      { step: "created", at: "2026-12-07T06:10:00.000Z", by: "Bilal" },
      { step: "submitted", at: "2026-12-07T06:15:00.000Z", by: "Bilal" },
      { step: "approved", at: "2026-12-08T05:00:00.000Z", by: "Owner" },
    ],
    you_can: { ...NONE, cancel: true, record_delivery: true },
    shortage_claim: { units_short: 2, units_damaged: 0, claim_by: "2026-12-13", return_terms: "Short or damaged bags: tell us on WhatsApp within 3 days with a photo." },
  } satisfies Order,
  xss: { ...base, supplier: XSS, note: XSS, lines: [{ ...base.lines[0]!, name: XSS }], timeline: [{ step: "created", at: "2026-12-12T06:10:00.000Z", by: XSS }], whatsapp_link: "javascript:alert(1)" } satisfies Order,
};

// approve_order's first answer when the client has no confirmation form.
export const needsConfirmation: ConfirmationAsk = {
  status: "needs_confirmation",
  summary: "Approve PO-0012: 2 line(s) from Chai Ghar Distributors, total Rs 153,400.",
  type_this: "PO-0012",
  confirmation_token: "preview.token.not-a-real-one-abcdefghijkl",
  expires_at: "2026-12-13T05:05:00.000Z",
};
export { approvedOrder };

export const dashboard: Record<"normal" | "empty", DashboardResult> = {
  normal: {
    stock_value_rs: 2_846_300,
    products: 62,
    low: 3,
    out: 1,
    slow: 2,
    orders_waiting_approval: 1,
    waiting_value_rs: 153_400,
    deliveries_due: 1,
    deliveries_late: 1,
    shortages_this_month: { units_short: 2, units_damaged: 0, orders: 1 },
    fastest_movers: [
      { sku: "OIL-COOK-1L", name: "Sunrise Cooking Oil 1 L pouch", unit: "piece", sold_last_28_days: 560, on_hand: 40, status: "low" },
      { sku: "OIL-COOK-5L", name: "Sunrise Cooking Oil 5 L tin", unit: "piece", sold_last_28_days: 336, on_hand: 18, status: "low" },
      { sku: "GHEE-BAN-1", name: "Banaspati Ghee 1 kg pack", unit: "piece", sold_last_28_days: 252, on_hand: 120, status: "ok" },
      { sku: "TEA-DAN-475", name: "Karak Danedar Tea 475 g", unit: "piece", sold_last_28_days: 252, on_hand: 90, status: "ok" },
      { sku: "ATTA-10", name: "Chakki Atta 10 kg", unit: "bag", sold_last_28_days: 196, on_hand: 70, status: "ok" },
    ],
    needs_attention: [
      { sku: "MASALA-GAR-100", name: "Garam Masala 100 g", unit: "piece", on_hand: 0, status: "out" },
      { sku: "OIL-COOK-5L", name: "Sunrise Cooking Oil 5 L tin", unit: "piece", on_hand: 18, status: "low" },
      { sku: "SUGAR-50", name: "Sugar 50 kg", unit: "bag", on_hand: 3, status: "low" },
    ],
  },
  empty: {
    stock_value_rs: 0,
    products: 0,
    low: 0,
    out: 0,
    slow: 0,
    orders_waiting_approval: 0,
    waiting_value_rs: 0,
    deliveries_due: 0,
    deliveries_late: 0,
    shortages_this_month: { units_short: 0, units_damaged: 0, orders: 0 },
    fastest_movers: [],
    needs_attention: [],
  },
};
