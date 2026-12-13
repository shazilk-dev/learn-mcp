// Sample tool results for the preview page (made-up data, no company's real rows).
// Every scenario is a state a widget must handle: normal, empty, error, hostile text.
import type { DashboardResult, FormLookup, OrderDetail, OrdersResult, SummaryResult } from "../src/shared/types";

type Result = { content: { type: "text"; text: string }[]; structuredContent?: Record<string, unknown>; isError?: boolean };
const text = (t: string): Result["content"] => [{ type: "text", text: t }];
export const failure = (t: string): Result => ({ content: text(t), isError: true });

const names = ["Khyber Wholesale", "Al-Madina General Store", "Noor Grocers", "Metro Corner Shop", "Fresh Basket"];
const page = (from: number, count: number, next: string | null, customerOverride?: string): OrdersResult => ({
  orders: Array.from({ length: count }, (_, i) => ({
    order_id: `SO-${String(from - i).padStart(4, "0")}`,
    order_date: `2026-11-${String(28 - i).padStart(2, "0")}`,
    customer_id: 10 + (i % 5),
    customer: i === 1 && customerOverride ? customerOverride : names[i % 5]!,
    lines: 1 + (i % 4),
    total: 12_500 + i * 4_375,
  })),
  next_cursor: next,
  page_total: 150_000,
  currency: "PKR",
});

export const orders = {
  normal: page(210, 8, "cursor-2"),
  page2: page(202, 5, null),
  empty: { orders: [], next_cursor: null, page_total: 0, currency: "PKR" } satisfies OrdersResult,
  // A customer name that tries to run script. The page must show it as plain text.
  xss: page(210, 4, null, '<img src=x onerror="document.title=\'HACKED\'"><b>Evil Traders</b>'),
};

export const detail: OrderDetail = {
  order_id: "SO-0210",
  order_date: "2026-11-28",
  customer_id: 10,
  customer: "Khyber Wholesale",
  lines: [
    { line_no: 1, product_id: 3, product: "Basmati Rice 5kg", quantity: 10, unit_price: 1990, line_total: 19900 },
    { line_no: 2, product_id: 8, product: "Cooking Oil 5L", quantity: 4, unit_price: 2950, line_total: 11800 },
  ],
  total: 31700,
  currency: "PKR",
};

const months = Array.from({ length: 12 }, (_, i) => ({
  label: `2026-${String(i + 1).padStart(2, "0")}`,
  id: null,
  orders: 10 + i * 2,
  units: 100 + i * 15,
  revenue: 180_000 + ((i * 7919) % 9) * 60_000,
}));
export const summaries = {
  month: {
    group_by: "month",
    period: { label: "last 12 months", from: "2026-01-01", to: "2027-01-01" },
    currency: "PKR",
    rows: months,
    totals: { orders: months.reduce((a, r) => a + r.orders, 0), units: months.reduce((a, r) => a + r.units, 0), revenue: months.reduce((a, r) => a + r.revenue, 0) },
  } satisfies SummaryResult,
  product: {
    group_by: "product",
    period: { label: "last month", from: "2026-11-01", to: "2026-12-01" },
    currency: "PKR",
    rows: [
      { label: "Basmati Rice 5kg", id: 3, orders: 31, units: 240, revenue: 477_600 },
      { label: "Cooking Oil 5L", id: 8, orders: 22, units: 130, revenue: 383_500 },
      { label: "Black Tea 950g", id: 5, orders: 18, units: 96, revenue: 148_800 },
      { label: "Nimko Mix 400g", id: 11, orders: 4, units: 20, revenue: 5_600, below_threshold: true },
      { label: "Everything else", id: null, orders: null, units: 61, revenue: 40_100 },
    ],
    totals: { orders: 60, units: 547, revenue: 1_055_600 },
  } satisfies SummaryResult,
  empty: { group_by: "product", period: { label: "last month", from: "2026-11-01", to: "2026-12-01" }, currency: "PKR", rows: [], totals: { orders: 0, units: 0, revenue: 0 } } satisfies SummaryResult,
};

export const lookup: FormLookup = {
  customers: [
    { id: 10, name: "Khyber Wholesale", city: "Peshawar" },
    { id: 11, name: "Khyber Mart", city: "Lahore" },
  ],
  products: [
    { id: 3, name: "Basmati Rice 5kg", category: "Rice & Flour", list_price: 1990 },
    { id: 8, name: "Cooking Oil 5L", category: "Oil & Ghee", list_price: 2950 },
  ],
};
export const created: OrderDetail = { ...detail, order_id: "SO-0211" };

// Step 19: the dashboard. Made-up figures.
const trendPoints = ["2025-12", "2026-01", "2026-02", "2026-03", "2026-04", "2026-05", "2026-06", "2026-07", "2026-08", "2026-09", "2026-10", "2026-11"].map((month, i) => ({
  month,
  revenue: 410_000 + ((i * 7) % 5) * 90_000,
  highlight: i === 11,
  estimate: false,
}));
const overview: DashboardResult = {
  period: { label: "last month", from: "2026-11-01", to: "2026-12-01" },
  currency: "PKR",
  views: ["kpis", "revenue_trend", "top_products", "recent_orders"],
  top: 5,
  totals: { orders: 33, units: 640, revenue: 612_500 },
  panels: [
    {
      view: "kpis",
      title: "Key figures",
      note: "Change is against the period of the same length just before.",
      cards: [
        { label: "Revenue", value: 612_500, kind: "money", change_percent: 12.4, target: 600_000 },
        { label: "Orders", value: 33, kind: "count", change_percent: 17.9 },
        { label: "Units", value: 640, kind: "count", change_percent: -3.1 },
        { label: "Average order", value: 18_561, kind: "money", change_percent: -4.6 },
      ],
    },
    { view: "revenue_trend", title: "Revenue by month", points: trendPoints },
    {
      view: "top_products",
      title: "Top products",
      rows: [
        { name: "Basmati Rice 5kg", units: 120, revenue: 238_800 },
        { name: "Cooking Oil 5L", units: 60, revenue: 177_000 },
        { name: '<img src=x onerror="document.title=1">', units: 20, revenue: 40_000 },
      ],
    },
    { view: "recent_orders", title: "Latest orders", rows: detail.lines.map((l, i) => ({ order_id: `SO-021${i}`, order_date: "2026-11-28", customer: "Khyber Wholesale", total: l.line_total })) },
  ],
};
export const dashboard: Record<"overview" | "quarter" | "pending", DashboardResult> = {
  overview,
  quarter: { ...overview, period: { label: "last quarter (2026-07 to 2026-09)", from: "2026-07-01", to: "2026-10-01" }, totals: { orders: 112, units: 2210, revenue: 2_041_000 } },
  pending: {
    period: { label: "last month", from: "2026-11-01", to: "2026-12-01" },
    currency: "PKR",
    views: ["draft_order", "import_status", "report_status", "forecast"],
    top: 5,
    totals: { orders: 33, units: 640, revenue: 612_500 },
    panels: [
      { view: "draft_order", title: "Draft order", note: "Not saved as an order.", customer: "City Mart", lines: [{ product: "Basmati Rice 5kg", quantity: 3, line_total: 5_970 }], total: 5_970 },
      {
        view: "import_status",
        title: "Latest order import",
        note: "Import finished.",
        cards: [
          { label: "Rows", value: 40, kind: "count" },
          { label: "Imported", value: 38, kind: "count" },
          { label: "Failed", value: 2, kind: "count" },
          { label: "Waiting", value: 0, kind: "count" },
        ],
      },
      { view: "report_status", title: "Latest sales report", note: "2026-01 to 2026-12 (12 months): awaiting approval.", progress: 100 },
      {
        view: "forecast",
        title: "Sales forecast (estimate)",
        note: "An estimate, not a promise: a straight line through the last 6 full months.",
        points: [...trendPoints.slice(6).map((p) => ({ ...p, highlight: false })), ...["2026-12", "2027-01", "2027-02"].map((month, i) => ({ month, revenue: 640_000 + i * 15_000, highlight: true, estimate: true }))],
      },
    ],
  },
};
