// Sample tool results for the preview page (made-up data, no company's real rows).
// Every scenario is a state a widget must handle: normal, empty, error, hostile text.
import type { FormLookup, OrderDetail, OrdersResult, SummaryResult } from "../src/shared/types";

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
