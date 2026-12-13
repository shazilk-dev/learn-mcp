// The shapes of the tool results the widgets show. They mirror the tools'
// output schemas in src/server.ts (the server is the source of truth).
export interface OrderRow {
  order_id: string;
  order_date: string;
  customer_id: number;
  customer: string;
  lines: number;
  total: number;
}
export interface OrdersResult {
  orders: OrderRow[];
  next_cursor: string | null;
  page_total: number;
  currency: string;
}
export interface OrderLine {
  line_no: number;
  product_id: number;
  product: string;
  quantity: number;
  unit_price: number;
  line_total: number;
}
export interface OrderDetail {
  order_id: string;
  order_date: string;
  customer_id: number;
  customer: string;
  lines: OrderLine[];
  total: number;
  currency: string;
}
export interface SummaryRow {
  label: string;
  id: number | null;
  orders: number | null;
  units: number;
  revenue: number;
  below_threshold?: boolean;
}
export interface SummaryResult {
  group_by: string;
  period: { label: string; from: string; to: string };
  currency: string;
  rows: SummaryRow[];
  totals: { orders: number; units: number; revenue: number };
}
export interface FormLookup {
  customers: { id: number; name: string; city?: string }[];
  products: { id: number; name: string; category?: string; list_price?: number }[];
}
// Step 14: what get_report_status returns (and a finished task's result).
export interface ReportSummary {
  year: number;
  from_month: string;
  to_month: string;
  month_count: number;
  total_revenue: number;
  total_orders: number;
  best_month: string | null;
  months: { month: string; orders: number; revenue: number }[];
  top_products: { name: string; quantity: number; revenue: number }[];
  top_customers: { name: string; orders: number; revenue: number }[];
}
export interface ReportStatus {
  report_id: string;
  from_month: string;
  months: number;
  status: string;
  finished: boolean;
  progress: number;
  current_step: string;
  next_step?: string;
  stop_reason?: string;
  currency: string;
  report?: ReportSummary;
}
// What the start tool returns when the app has no Tasks support: just the id.
export interface ReportStarted {
  report_id: string;
  already_started?: boolean;
}
// Step 19: what show_dashboard returns (mirrors the panel schemas in src/dashboard.ts).
export interface KpiCard {
  label: string;
  value: number;
  kind: "money" | "count";
  change_percent?: number;
  target?: number;
}
export interface TrendPoint {
  month: string;
  revenue: number;
  highlight: boolean;
  estimate: boolean;
}
// One member for each view, so TypeScript can narrow to exactly one of them.
type Panel<V extends string, Data> = { view: V; title: string; note?: string } & Data;
type Cards = { cards: KpiCard[] };
type Points = { points: TrendPoint[] };
type Ranked = { rows: { name: string; units: number; revenue: number }[] };
export type DashboardPanel =
  | Panel<"kpis", Cards>
  | Panel<"import_status", Cards>
  | Panel<"revenue_trend", Points>
  | Panel<"forecast", Points>
  | Panel<"top_products", Ranked>
  | Panel<"top_customers", Ranked>
  | Panel<"recent_orders", { rows: { order_id: string; order_date: string; customer: string; total: number }[] }>
  | Panel<"draft_order", { customer?: string; lines: { product: string; quantity: number; line_total: number }[]; total: number }>
  | Panel<"report_status", { progress?: number }>;
export type ViewName = DashboardPanel["view"];
export interface DashboardResult {
  period: { label: string; from: string; to: string };
  currency: string;
  views: string[];
  top: number;
  totals?: { orders: number; units: number; revenue: number };
  panels: DashboardPanel[];
}
