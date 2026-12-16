// The shapes of tool results the widgets read (structuredContent). They mirror the
// server's Zod output schemas (showStockOut, reorderOut, dashboardOut in
// src/stock-tools.ts and orderOut in src/order-tools.ts). test/widgets.test.ts
// checks the preview's sample data against those schemas, so a change on one
// side that the other doesn't follow fails a test.
//
// The widgets are a separate bundle (no Zod in the page, to keep it small), so
// the small `is...` checks below decide whether a result is one the page can draw.

export type StockStatus = "out" | "low" | "slow" | "ok";

export interface StockLine {
  sku: string;
  name: string;
  category: string;
  unit: string;
  on_hand: number;
  on_order: number;
  in_draft: number;
  reorder_point: number;
  avg_daily_sales: number;
  days_of_cover?: number;
  status: StockStatus;
  supplier?: string;
}

export interface StockResult {
  counts: { products: number; out: number; low: number; slow: number; ok: number };
  total: number;
  items: StockLine[];
}

export interface ReorderLine {
  sku: string;
  name: string;
  unit: string;
  status: "low" | "out";
  on_hand: number;
  on_order: number;
  in_draft: number;
  avg_daily_sales: number;
  days_of_cover?: number;
  suggested_qty: number;
  pack_size: number;
  unit_cost_rs?: number;
  estimated_cost_rs?: number;
  supplier?: string;
  why: string;
}

export interface ReorderResult {
  reorder: ReorderLine[];
  slow: { sku: string; name: string; unit: string; on_hand: number; days_of_cover?: number; advice: string }[];
  estimated_total_rs: number;
}

// What add_to_order answers: one entry per supplier draft it touched.
export interface AddedResult {
  orders: { po_number: string; supplier: string; created: boolean; added: { sku: string; name: string; qty: number; on_draft: number; unit_cost_rs: number }[]; total_rs: number }[];
}

export type OrderStatus = "draft" | "submitted" | "approved" | "rejected" | "partially_received" | "received" | "cancelled";

export interface OrderLine {
  sku: string;
  name: string;
  unit: string;
  qty_ordered: number;
  unit_cost_rs: number;
  line_total_rs: number;
  received: number;
  damaged: number;
  short: number;
}

export interface Order {
  po_number: string;
  order_status: OrderStatus;
  supplier: string;
  supplier_whatsapp: string;
  note: string;
  total_rs: number;
  expected_on?: string;
  lines: OrderLine[];
  timeline: { step: "created" | "submitted" | "approved" | "rejected" | "cancelled"; at: string; by: string; reason?: string }[];
  whatsapp_link?: string;
  you_can: { approve: boolean; reject: boolean; cancel: boolean; change_lines: boolean; record_delivery: boolean };
  // Only on record_delivery's answer.
  shortage_claim?: { units_short: number; units_damaged: number; claim_by: string; return_terms: string };
}

// approve_order and cancel_order answer this first when the client has no
// confirmation form: nothing changed yet, the person must type `type_this`.
export interface ConfirmationAsk {
  status: "needs_confirmation" | "cancelled";
  summary?: string;
  type_this?: string;
  confirmation_token?: string;
  expires_at?: string;
}

export interface DashboardResult {
  stock_value_rs: number;
  products: number;
  low: number;
  out: number;
  slow: number;
  orders_waiting_approval: number;
  waiting_value_rs: number;
  deliveries_due: number;
  deliveries_late: number;
  shortages_this_month: { units_short: number; units_damaged: number; orders: number };
  fastest_movers: { sku: string; name: string; unit: string; sold_last_28_days: number; on_hand: number; status: StockStatus }[];
  needs_attention: { sku: string; name: string; unit: string; on_hand: number; status: StockStatus }[];
}

// One figure on a KPI card (the dashboard's top row).
export interface KpiCard {
  label: string;
  value: number;
  kind: "money" | "count";
  // A short line under the figure, like "Rs 153,400 waiting" or "2 late".
  note?: string;
  // warn: needs someone's attention (drawn with a mark and a word, not colour alone).
  tone?: "warn";
}

// ---- the checks ------------------------------------------------------------

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;

export const isStock = (v: unknown): v is StockResult => isObj(v) && isObj(v.counts) && Array.isArray(v.items) && typeof v.total === "number";
export const isReorder = (v: unknown): v is ReorderResult => isObj(v) && Array.isArray(v.reorder) && Array.isArray(v.slow);
export const isAdded = (v: unknown): v is AddedResult => isObj(v) && Array.isArray(v.orders);
export const isOrder = (v: unknown): v is Order => isObj(v) && typeof v.po_number === "string" && Array.isArray(v.lines) && isObj(v.you_can);
export const isConfirmationAsk = (v: unknown): v is ConfirmationAsk => isObj(v) && (v.status === "needs_confirmation" || v.status === "cancelled") && !Array.isArray(v.lines);
export const isDashboard = (v: unknown): v is DashboardResult => isObj(v) && typeof v.stock_value_rs === "number" && Array.isArray(v.fastest_movers);
// The order card draws an order, or the "type the number to confirm" step before one.
export const isOrderOrAsk = (v: unknown): v is Order | ConfirmationAsk => isOrder(v) || isConfirmationAsk(v);
