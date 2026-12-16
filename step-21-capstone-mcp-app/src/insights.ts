import type { Query } from "./db";
import { paisaToRs, toNumber } from "./money";
import { stockRows, type StockRow } from "./stock";
import type { TenantContext } from "./tenant";

// ---------------------------------------------------------------------------
// The two "thinking" tools: what to order (suggest_reorder) and how the shop is
// doing (show_dashboard). Both read the same stock lines as show_stock
// (stock.ts), so "low" means the same thing everywhere.
//
// The reorder rule is a fixed, tested calculation, not instructions to the
// model (PLAN.md 2.7: why Skills were left out):
//   order enough to last the supplier's lead time + the safety days + two more
//   weeks, minus what is on the shelf, on sent orders and in drafts, rounded UP
//   to the supplier's pack size.
// ---------------------------------------------------------------------------

type Who = Pick<TenantContext, "orgId" | "userId">;

// Days of selling an order should cover after it arrives (two weeks: most
// suppliers deliver weekly, so this leaves one delivery of slack).
export const COVER_AFTER_ARRIVAL_DAYS = 14;

export interface Suggestion {
  sku: string;
  name: string;
  unit: string;
  status: "low" | "out";
  on_hand: number;
  on_order: number; // on orders that were sent
  in_draft: number; // on drafts that were NOT sent: not ordered yet
  avg_daily_sales: number;
  days_of_cover?: number;
  suggested_qty: number; // 0 = enough is already on order or in a draft
  pack_size: number;
  unit_cost_rs?: number;
  estimated_cost_rs?: number;
  supplier?: string; // the preferred supplier, who add_to_order sends it to
  why: string;
}

// The quantity for one product, as a pure function so it is easy to test.
export function suggestedQty(row: Pick<StockRow, "avgDailySales" | "sold28d" | "leadTimeDays" | "onHand" | "onOrder" | "inDraft" | "packSize" | "reorderPoint">, safetyDays: number): number {
  const daily = row.sold28d / 28;
  // No recent sales: just get back above the shop's own reorder point.
  const target = daily > 0 ? Math.ceil(daily * (row.leadTimeDays + safetyDays + COVER_AFTER_ARRIVAL_DAYS)) : row.reorderPoint + 1;
  // Drafts count too, so adding the suggestion never doubles a line that is already in a draft (the wording below says they are NOT ordered yet).
  const need = Math.max(0, target - row.onHand - row.onOrder - row.inDraft);
  const pack = Math.max(1, row.packSize);
  return Math.ceil(need / pack) * pack;
}

export async function suggestReorder(query: Query, who: Who, safetyDays: number, supplier?: string) {
  const rows = (await stockRows(query, who, safetyDays)).filter((r) => !supplier || r.supplier === supplier);
  const fast: Suggestion[] = rows
    .filter((r): r is StockRow & { status: "low" | "out" } => r.status === "low" || r.status === "out")
    .map((r) => {
      const qty = suggestedQty(r, safetyDays);
      const cover = r.daysOfCover !== undefined ? `${r.daysOfCover} days of stock left` : "no sales in the last 4 weeks";
      const why =
        qty === 0
          ? r.onOrder > 0
            ? `${r.onOrder} already ordered, enough for now${r.inDraft > 0 ? ` (plus ${r.inDraft} in a draft)` : ""}`
            : `${r.inDraft} in a draft order that is NOT sent yet: submit it, because nothing is ordered until then`
          : r.status === "out"
            ? "out of stock"
            : `${cover}; ${r.supplier ?? "the supplier"} takes ${r.leadTimeDays} days to deliver`;
      return {
        sku: r.sku,
        name: r.name,
        unit: r.unit,
        status: r.status,
        on_hand: r.onHand,
        on_order: r.onOrder,
        in_draft: r.inDraft,
        avg_daily_sales: r.avgDailySales,
        ...(r.daysOfCover !== undefined ? { days_of_cover: r.daysOfCover } : {}),
        suggested_qty: qty,
        pack_size: r.packSize,
        ...(r.unitCostRs !== undefined ? { unit_cost_rs: r.unitCostRs, estimated_cost_rs: Math.round(qty * r.unitCostRs * 100) / 100 } : {}),
        ...(r.supplier ? { supplier: r.supplier } : {}),
        why,
      };
    })
    .sort((a, b) => (a.status === b.status ? (a.days_of_cover ?? 0) - (b.days_of_cover ?? 0) : a.status === "out" ? -1 : 1));

  // Slow movers: more than two months of stock. Ordering more ties up cash
  // (the tea brand that was over-ordered, client list).
  const slow = rows
    .filter((r) => r.status === "slow" && r.onHand > 0)
    .sort((a, b) => (b.daysOfCover ?? Infinity) - (a.daysOfCover ?? Infinity))
    .slice(0, 20)
    .map((r) => ({
      sku: r.sku,
      name: r.name,
      unit: r.unit,
      on_hand: r.onHand,
      ...(r.daysOfCover !== undefined ? { days_of_cover: r.daysOfCover } : {}),
      advice: r.daysOfCover !== undefined ? `about ${Math.round(r.daysOfCover)} days of stock: don't reorder` : "no sales in 4 weeks: don't reorder",
    }));

  const toOrder = fast.filter((s) => s.suggested_qty > 0);
  return {
    reorder: fast,
    slow,
    estimated_total_rs: Math.round(toOrder.reduce((sum, s) => sum + (s.estimated_cost_rs ?? 0) * 100, 0)) / 100,
  };
}

// ---- The dashboard ("dukaan kaisi chal rahi hai?") --------------------------

export async function dashboard(query: Query, who: Who, safetyDays: number, timeZone: string) {
  const rows = await stockRows(query, who, safetyDays);
  const [orders] = await query(
    `SELECT
       count(*) FILTER (WHERE po.status = 'submitted')::int AS waiting,
       coalesce(sum(t.paisa) FILTER (WHERE po.status = 'submitted'), 0)::text AS waiting_paisa,
       count(*) FILTER (WHERE po.status IN ('approved', 'partially_received') AND po.expected_on <= (now() AT TIME ZONE $2)::date
                          AND po.expected_on >= (now() AT TIME ZONE $2)::date - 2)::int AS due,
       count(*) FILTER (WHERE po.status IN ('approved', 'partially_received') AND po.expected_on < (now() AT TIME ZONE $2)::date - 2)::int AS late
     FROM purchase_orders po
     LEFT JOIN (SELECT po_id, sum(qty_ordered * unit_cost_paisa) AS paisa FROM purchase_order_lines WHERE org_id = $1 GROUP BY po_id) t ON t.po_id = po.id
     WHERE po.org_id = $1`,
    [who.orgId, timeZone],
  );
  // "This month" is the shop's month, in its own time zone.
  const [shortages] = await query(
    `SELECT coalesce(sum(dl.qty_short), 0)::int AS short, coalesce(sum(dl.qty_damaged), 0)::int AS damaged,
            count(DISTINCT dv.po_id)::int AS orders
     FROM delivery_lines dl
     JOIN deliveries dv ON dv.org_id = dl.org_id AND dv.id = dl.delivery_id
     WHERE dl.org_id = $1 AND (dl.qty_short > 0 OR dl.qty_damaged > 0)
       AND dv.received_at >= (date_trunc('month', now() AT TIME ZONE $2) AT TIME ZONE $2)`,
    [who.orgId, timeZone],
  );
  const count = (status: string) => rows.filter((r) => r.status === status).length;
  const stockValue = rows.reduce((sum, r) => sum + Math.max(0, r.onHand) * Math.round((r.unitCostRs ?? 0) * 100), 0);
  return {
    stock_value_rs: paisaToRs(stockValue),
    products: rows.length,
    low: count("low"),
    out: count("out"),
    slow: count("slow"),
    orders_waiting_approval: toNumber(orders?.waiting),
    waiting_value_rs: paisaToRs(orders?.waiting_paisa),
    deliveries_due: toNumber(orders?.due),
    deliveries_late: toNumber(orders?.late),
    shortages_this_month: { units_short: toNumber(shortages?.short), units_damaged: toNumber(shortages?.damaged), orders: toNumber(shortages?.orders) },
    fastest_movers: [...rows]
      .filter((r) => r.sold28d > 0)
      .sort((a, b) => b.sold28d - a.sold28d)
      .slice(0, 5)
      .map((r) => ({ sku: r.sku, name: r.name, unit: r.unit, sold_last_28_days: r.sold28d, on_hand: r.onHand, status: r.status })),
    // The products to act on first, for the screen's short list.
    needs_attention: rows
      .filter((r) => r.status === "out" || r.status === "low")
      .slice(0, 8)
      .map((r) => ({ sku: r.sku, name: r.name, unit: r.unit, on_hand: r.onHand, status: r.status })),
  };
}
