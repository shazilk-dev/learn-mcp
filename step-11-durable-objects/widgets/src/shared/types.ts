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
