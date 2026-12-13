import { z } from "zod";
import type { Query } from "./db";
import { listOrders, salesSummary, SUMMARY_TOTAL_SQL } from "./orders";
import { MONTH_TOTALS_SQL, addMonths } from "./reports";
import type { DateRange } from "./sales";

// ---------------------------------------------------------------------------
// Step 19: the VIEW LIBRARY behind show_dashboard.
//
// The model chooses which views to show. It never supplies what is in them: each
// panel is built here, from the caller's own company. There is NO new SQL: every
// query below is one an earlier tool already runs, filtered by `org_id = $1`,
// inside the company's transaction.
// ---------------------------------------------------------------------------

export const VIEWS = [
  "kpis",
  "revenue_trend",
  "top_products",
  "top_customers",
  "recent_orders",
  "forecast",
  "draft_order",
  "import_status",
  "report_status",
] as const;
export type ViewName = (typeof VIEWS)[number];
export const MAX_VIEWS = 6;

// Shown to the model in the tool description: when to pick each view.
export const VIEW_GUIDE: Record<ViewName, string> = {
  kpis: "revenue, orders, units and average order for the period, with the change on the period before and the target",
  revenue_trend: "revenue for twelve months, to see a trend",
  top_products: "best-selling products in the period",
  top_customers: "biggest customers in the period",
  recent_orders: "the latest orders of the period",
  forecast: "a simple estimate of the next three months",
  draft_order: "the user's own unsaved draft order",
  import_status: "the user's own latest CSV order import",
  report_status: "the company's latest background sales report",
};

// The views built from sales figures (the others show work in progress).
export const SALES_VIEWS: readonly ViewName[] = ["kpis", "revenue_trend", "top_products", "top_customers", "recent_orders", "forecast"];

// ---- The shape of each panel -------------------------------------------------

const card = z.object({
  label: z.string(),
  value: z.number(),
  kind: z.enum(["money", "count"]),
  change_percent: z.number().optional(),
  target: z.number().optional(),
});
const point = z.object({ month: z.string(), revenue: z.number(), highlight: z.boolean(), estimate: z.boolean() });
const ranked = z.object({ name: z.string(), units: z.number(), revenue: z.number() });

export const panelSchema = z.discriminatedUnion("view", [
  z.object({ view: z.literal("kpis"), title: z.string(), note: z.string().optional(), cards: z.array(card) }),
  z.object({ view: z.literal("revenue_trend"), title: z.string(), note: z.string().optional(), points: z.array(point) }),
  z.object({ view: z.literal("forecast"), title: z.string(), note: z.string().optional(), points: z.array(point) }),
  z.object({ view: z.literal("top_products"), title: z.string(), note: z.string().optional(), rows: z.array(ranked) }),
  z.object({ view: z.literal("top_customers"), title: z.string(), note: z.string().optional(), rows: z.array(ranked) }),
  z.object({
    view: z.literal("recent_orders"),
    title: z.string(),
    note: z.string().optional(),
    rows: z.array(z.object({ order_id: z.string(), order_date: z.string(), customer: z.string(), total: z.number() })),
  }),
  z.object({
    view: z.literal("draft_order"),
    title: z.string(),
    note: z.string().optional(),
    customer: z.string().optional(),
    lines: z.array(z.object({ product: z.string(), quantity: z.number(), line_total: z.number() })),
    total: z.number(),
  }),
  z.object({ view: z.literal("import_status"), title: z.string(), note: z.string().optional(), cards: z.array(card) }),
  z.object({ view: z.literal("report_status"), title: z.string(), note: z.string().optional(), progress: z.number().optional() }),
]);
export type Panel = z.infer<typeof panelSchema>;
export type PanelOf<V extends ViewName> = Extract<Panel, { view: V }>;

// ---- Pure maths (unit-tested in test/dashboard.test.ts) ------------------------

const round2 = (n: number) => Math.round(n * 100) / 100;
const monthOfDate = (iso: string) => iso.slice(0, 7);

export function monthsBetween(from: string, to: string): number {
  const index = (iso: string) => Number(iso.slice(0, 4)) * 12 + Number(iso.slice(5, 7));
  return index(to) - index(from);
}

// The period of the same length just before. "All time" has none.
export function previousRange(range: DateRange): DateRange | null {
  if (range.from < "2000-01-01") return null;
  const months = monthsBetween(range.from, range.to);
  return { label: "the period before", from: `${addMonths(monthOfDate(range.from), -months)}-01`, to: range.from };
}

// Undefined when there is nothing to compare with: 0 -> 500 is not "+infinity %".
export function changePercent(now: number, before: number): number | undefined {
  return before > 0 ? Math.round(((now - before) / before) * 1000) / 10 : undefined;
}

// A straight line through the history (least squares), carried forward. It is a
// deliberately simple estimate that a person can check by hand, and it says so on
// screen. Never below zero.
export function straightLineForecast(history: number[], ahead: number): number[] {
  const n = history.length;
  if (n === 0) return Array.from({ length: ahead }, () => 0);
  const meanX = (n - 1) / 2;
  const meanY = history.reduce((s, y) => s + y, 0) / n;
  const spread = history.reduce((s, _y, x) => s + (x - meanX) ** 2, 0);
  const slope = spread === 0 ? 0 : history.reduce((s, y, x) => s + (x - meanX) * (y - meanY), 0) / spread;
  return Array.from({ length: ahead }, (_, i) => Math.max(0, round2(meanY + slope * (n + i - meanX))));
}

export const FORECAST_HISTORY = 6;
export const FORECAST_AHEAD = 3;
export const TREND_MONTHS = 12;

// ---- Building the panels from the database ------------------------------------

export interface SalesContext {
  orgId: string;
  range: DateRange;
  today: Date;
  top: number;
  monthlyRevenueTarget: number;
  monthlyOrderTarget: number;
}

export interface Totals {
  orders: number;
  units: number;
  revenue: number;
}

export async function readTotals(query: Query, orgId: string, range: DateRange): Promise<Totals> {
  const [row] = await query(SUMMARY_TOTAL_SQL, [orgId, range.from, range.to]);
  return { orders: Number(row?.orders ?? 0), units: Number(row?.units ?? 0), revenue: Number(row?.revenue ?? 0) };
}

// Revenue for each of `count` months ending with `lastMonth`, months without sales as 0.
async function monthlyRevenue(query: Query, orgId: string, lastMonth: string, count: number): Promise<{ month: string; revenue: number }[]> {
  const first = addMonths(lastMonth, 1 - count);
  const rows = await query(MONTH_TOTALS_SQL, [orgId, `${first}-01`, `${addMonths(lastMonth, 1)}-01`]);
  const found = new Map(rows.map((r) => [String(r.month), Number(r.revenue)]));
  return Array.from({ length: count }, (_, i) => {
    const month = addMonths(first, i);
    return { month, revenue: round2(found.get(month) ?? 0) };
  });
}

async function kpis(query: Query, c: SalesContext, totals: Totals): Promise<PanelOf<"kpis">> {
  const { range, today } = c;
  // A period that has not ended is not compared: half a month against a whole
  // month would look like a fall that did not happen.
  const running = range.to > today.toISOString().slice(0, 10);
  const before = running ? null : previousRange(range);
  const previous = before ? await readTotals(query, c.orgId, before) : null;
  const average = (t: Totals) => (t.orders > 0 ? round2(t.revenue / t.orders) : 0);
  const change = (now: number, then: number | undefined) => {
    const percent = then === undefined ? undefined : changePercent(now, then);
    return percent === undefined ? {} : { change_percent: percent };
  };
  // Targets are monthly, so a quarter's target is three of them. "All time" has none.
  const months = range.from < "2000-01-01" ? 0 : monthsBetween(range.from, range.to);
  const target = (monthly: number) => (monthly > 0 && months > 0 ? { target: round2(monthly * months) } : {});
  return {
    view: "kpis",
    title: "Key figures",
    ...(running ? { note: "This period is not over yet, so it is not compared with the one before." } : previous ? { note: "Change is against the period of the same length just before." } : {}),
    cards: [
      { label: "Revenue", value: totals.revenue, kind: "money", ...change(totals.revenue, previous?.revenue), ...target(c.monthlyRevenueTarget) },
      { label: "Orders", value: totals.orders, kind: "count", ...change(totals.orders, previous?.orders), ...target(c.monthlyOrderTarget) },
      { label: "Units", value: totals.units, kind: "count", ...change(totals.units, previous?.units) },
      { label: "Average order", value: average(totals), kind: "money", ...change(average(totals), previous ? average(previous) : undefined) },
    ],
  };
}

async function trend(query: Query, c: SalesContext): Promise<PanelOf<"revenue_trend">> {
  const thisMonth = monthOfDate(c.today.toISOString());
  const periodLast = addMonths(monthOfDate(c.range.to), -1);
  const last = periodLast < thisMonth ? periodLast : thisMonth;
  const data = await monthlyRevenue(query, c.orgId, last, TREND_MONTHS);
  const from = monthOfDate(c.range.from);
  const to = monthOfDate(c.range.to);
  return {
    view: "revenue_trend",
    title: "Revenue by month",
    ...(last === thisMonth ? { note: `${thisMonth} is not over yet.` } : {}),
    points: data.map((p) => ({ ...p, highlight: p.month >= from && p.month < to, estimate: false })),
  };
}

// Always looks forward from today, whatever period was asked: the last six FULL
// months, then an estimate for this month and the two after it.
async function forecast(query: Query, c: SalesContext): Promise<PanelOf<"forecast">> {
  const thisMonth = monthOfDate(c.today.toISOString());
  const history = await monthlyRevenue(query, c.orgId, addMonths(thisMonth, -1), FORECAST_HISTORY);
  const next = straightLineForecast(history.map((p) => p.revenue), FORECAST_AHEAD);
  return {
    view: "forecast",
    title: "Sales forecast (estimate)",
    note: `An estimate, not a promise: a straight line through the last ${FORECAST_HISTORY} full months (${history[0]!.month} to ${history.at(-1)!.month}).`,
    points: [
      ...history.map((p) => ({ ...p, highlight: false, estimate: false })),
      ...next.map((revenue, i) => ({ month: addMonths(thisMonth, i), revenue, highlight: true, estimate: true })),
    ],
  };
}

async function ranking(query: Query, c: SalesContext, view: "top_products" | "top_customers"): Promise<Panel> {
  const groupBy = view === "top_products" ? "product" : "customer";
  const summary = await salesSummary(query, c.orgId, groupBy, c.range, c.top);
  return {
    view,
    title: view === "top_products" ? "Top products" : "Top customers",
    rows: summary.rows.map((r) => ({ name: r.label, units: r.units, revenue: r.revenue })),
  };
}

async function recentOrders(query: Query, c: SalesContext): Promise<PanelOf<"recent_orders">> {
  // list_orders takes an INCLUSIVE last day; a range's `to` is the day after it.
  const lastDay = new Date(Date.parse(`${c.range.to}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
  const { orders } = await listOrders(query, c.orgId, { from: c.range.from, to: lastDay }, 8, undefined);
  return {
    view: "recent_orders",
    title: "Latest orders",
    rows: orders.map((o) => ({ order_id: o.order_id, order_date: o.order_date, customer: o.customer, total: o.total })),
  };
}

// One sales view. `totals` is passed in so it is read once per dashboard.
export async function salesPanel(query: Query, view: ViewName, c: SalesContext, totals: Totals): Promise<Panel> {
  switch (view) {
    case "kpis":
      return kpis(query, c, totals);
    case "revenue_trend":
      return trend(query, c);
    case "forecast":
      return forecast(query, c);
    case "top_products":
    case "top_customers":
      return ranking(query, c, view);
    case "recent_orders":
      return recentOrders(query, c);
    default:
      throw new Error(`"${view}" is not a sales view.`);
  }
}

// ---- The same panels as text ---------------------------------------------------

// Every client gets this, and it is what the model reads: a screen it can't see
// must not be the only answer (book lesson 20.15).
export function panelText(panel: Panel, currency: string): string {
  const head = `## ${panel.title}${panel.note ? `\n(${panel.note})` : ""}`;
  const lines = (() => {
    switch (panel.view) {
      case "kpis":
      case "import_status":
        return panel.cards.map(
          (c) =>
            `${c.label}: ${c.value}${c.kind === "money" ? ` ${currency}` : ""}` +
            (c.change_percent === undefined ? "" : ` (${c.change_percent > 0 ? "+" : ""}${c.change_percent}% on the period before)`) +
            (c.target === undefined ? "" : ` (target ${c.target}: ${c.value >= c.target ? "reached" : "not reached"})`),
        );
      case "revenue_trend":
      case "forecast":
        return panel.points.map((p) => `${p.month}: ${p.revenue} ${currency}${p.estimate ? " (estimate)" : ""}`);
      case "top_products":
      case "top_customers":
        return panel.rows.map((r) => `${r.name}: ${r.units} units, ${r.revenue} ${currency}`);
      case "recent_orders":
        return panel.rows.map((r) => `${r.order_id} | ${r.order_date} | ${r.customer} | ${r.total} ${currency}`);
      case "draft_order":
        return [
          ...(panel.customer ? [`Customer: ${panel.customer}`] : []),
          ...panel.lines.map((l) => `${l.product} x ${l.quantity} = ${l.line_total} ${currency}`),
          ...(panel.lines.length ? [`Total: ${panel.total} ${currency} (not an order yet)`] : []),
        ];
      case "report_status":
        return panel.progress === undefined ? [] : [`${panel.progress}% read`];
    }
  })();
  return lines.length ? `${head}\n${lines.join("\n")}` : head;
}
