import { notFound, ToolProblem, type Query, type Row } from "./db";
import { normalizeSku, repeatedSkus } from "./inputs";
import { paisaToRs, toNumber } from "./money";
import type { TenantContext } from "./tenant";

// ---------------------------------------------------------------------------
// STOCK: what is on the shelf, how fast it sells, and the writes that change it
// (stock out at closing time, shelf counts). Deliveries are in purchasing.ts.
//
// Every function takes `query` (one forTenant transaction for the caller's
// company, src/db.ts) and the caller. Every SQL statement filters on
// org_id = $1 with $1 = the caller's company, on top of row-level security
// (test/query-check.test.ts proves it for every tool). Errors a person can fix
// are ToolProblems that list EVERY bad line, so the model can fix all of them
// and retry once.
// ---------------------------------------------------------------------------

type Who = Pick<TenantContext, "orgId" | "userId">;

// How many past days the sales speed is measured over. Four weeks smooths out
// one busy Friday, and still notices a product that has started to sell faster.
export const SALES_WINDOW_DAYS = 28;
// More than this many days of stock left = slow mover: don't reorder (PLAN.md 2.4).
export const SLOW_DAYS = 60;

export type StockStatus = "out" | "low" | "slow" | "ok";

export interface StockRow {
  productId: number;
  sku: string;
  name: string;
  category: string;
  unit: string;
  active: boolean;
  reorderPoint: number;
  onHand: number;
  onOrder: number; // still expected on orders that were SENT (submitted, approved, partly received)
  inDraft: number; // on draft orders: nobody has been asked for these yet
  sold28d: number;
  avgDailySales: number;
  daysOfCover?: number; // undefined = no sales in the window
  status: StockStatus;
  supplier?: string; // the preferred supplier
  leadTimeDays: number;
  packSize: number;
  unitCostRs?: number; // preferred supplier's price, else the cheapest
}

// ONE query gives every product's stock line. Why compute everything for the
// whole catalog instead of filtering in SQL: a shop has a few hundred products
// (the price covers up to 500), so this is one fast query, and every tool
// (show_stock, get_product, suggest_reorder, the dashboard) uses the SAME
// definition of "low", "out" and "slow". A second copy of that rule in another
// query could quietly disagree.
//
// low  = at or below the shop's reorder point, OR fewer days of stock than
//        the preferred supplier's lead time plus the safety days ($2)
// out  = nothing left
// slow = no sales in the window, or more than SLOW_DAYS of stock left
export const STOCK_ROWS_SQL = `
WITH sold AS (
  SELECT product_id, (-sum(qty_change))::int AS sold
  FROM stock_movements
  WHERE org_id = $1 AND kind = 'sale' AND created_at >= now() - make_interval(days => ${SALES_WINDOW_DAYS})
  GROUP BY product_id
), pref AS (
  SELECT sp.product_id, s.name AS supplier, s.lead_time_days, sp.pack_size, sp.unit_cost_paisa
  FROM supplier_products sp
  JOIN suppliers s ON s.org_id = sp.org_id AND s.id = sp.supplier_id
  WHERE sp.org_id = $1 AND sp.preferred
), cheapest AS (
  SELECT product_id, min(unit_cost_paisa) AS unit_cost_paisa
  FROM supplier_products
  WHERE org_id = $1
  GROUP BY product_id
), got AS (
  SELECT dv.po_id, dl.product_id, sum(dl.qty_received + dl.qty_damaged + dl.qty_short)::int AS units
  FROM delivery_lines dl
  JOIN deliveries dv ON dv.org_id = dl.org_id AND dv.id = dl.delivery_id
  WHERE dl.org_id = $1
  GROUP BY dv.po_id, dl.product_id
), on_order AS (
  SELECT l.product_id,
         coalesce(sum(greatest(l.qty_ordered - coalesce(got.units, 0), 0)) FILTER (WHERE po.status <> 'draft'), 0)::int AS units,
         coalesce(sum(l.qty_ordered) FILTER (WHERE po.status = 'draft'), 0)::int AS draft_units
  FROM purchase_order_lines l
  JOIN purchase_orders po ON po.org_id = l.org_id AND po.id = l.po_id
  LEFT JOIN got ON got.po_id = l.po_id AND got.product_id = l.product_id
  WHERE l.org_id = $1 AND po.status IN ('draft', 'submitted', 'approved', 'partially_received')
  GROUP BY l.product_id
), base AS (
  SELECT p.id, p.sku, p.name, p.category, p.unit, p.active, p.reorder_point,
         h.on_hand, coalesce(sold.sold, 0) AS sold, coalesce(on_order.units, 0) AS on_order, coalesce(on_order.draft_units, 0) AS in_draft,
         pref.supplier, coalesce(pref.lead_time_days, 0) AS lead_time_days, coalesce(pref.pack_size, 1) AS pack_size,
         coalesce(pref.unit_cost_paisa, cheapest.unit_cost_paisa) AS unit_cost_paisa
  FROM products p
  JOIN stock_on_hand h ON h.org_id = p.org_id AND h.product_id = p.id
  LEFT JOIN sold ON sold.product_id = p.id
  LEFT JOIN pref ON pref.product_id = p.id
  LEFT JOIN cheapest ON cheapest.product_id = p.id
  LEFT JOIN on_order ON on_order.product_id = p.id
  WHERE p.org_id = $1 AND (p.active OR p.id = ANY($3::bigint[]))
)
SELECT id, sku, name, category, unit, active, reorder_point, on_hand, sold, on_order, in_draft, supplier, lead_time_days, pack_size,
       unit_cost_paisa::text AS unit_cost_paisa,
       CASE WHEN sold > 0 THEN round(on_hand * ${SALES_WINDOW_DAYS}.0 / sold, 1) END AS days_of_cover,
       CASE WHEN on_hand <= 0 THEN 'out'
            WHEN on_hand <= reorder_point OR (sold > 0 AND on_hand * ${SALES_WINDOW_DAYS}.0 / sold < lead_time_days + $2) THEN 'low'
            WHEN sold = 0 OR on_hand * ${SALES_WINDOW_DAYS}.0 / sold > ${SLOW_DAYS} THEN 'slow'
            ELSE 'ok' END AS status
FROM base
ORDER BY name, id`;

const toStockRow = (r: Row): StockRow => {
  const sold = toNumber(r.sold);
  return {
    productId: toNumber(r.id),
    sku: String(r.sku),
    name: String(r.name),
    category: String(r.category),
    unit: String(r.unit),
    active: Boolean(r.active),
    reorderPoint: toNumber(r.reorder_point),
    onHand: toNumber(r.on_hand),
    onOrder: toNumber(r.on_order),
    inDraft: toNumber(r.in_draft),
    sold28d: sold,
    avgDailySales: Math.round((sold / SALES_WINDOW_DAYS) * 10) / 10,
    ...(r.days_of_cover !== null && r.days_of_cover !== undefined ? { daysOfCover: Number(r.days_of_cover) } : {}),
    status: r.status as StockStatus,
    ...(r.supplier ? { supplier: String(r.supplier) } : {}),
    leadTimeDays: toNumber(r.lead_time_days),
    packSize: toNumber(r.pack_size) || 1,
    ...(r.unit_cost_paisa !== null && r.unit_cost_paisa !== undefined ? { unitCostRs: paisaToRs(r.unit_cost_paisa) } : {}),
  };
};

// Every active product (plus the ones in `alsoIds`, even if switched off).
export async function stockRows(query: Query, who: Who, safetyDays: number, alsoIds: number[] = []): Promise<StockRow[]> {
  return (await query(STOCK_ROWS_SQL, [who.orgId, safetyDays, alsoIds])).map(toStockRow);
}

// ---- Finding products --------------------------------------------------------

export interface ProductRef {
  id: number;
  sku: string;
  name: string;
  unit: string;
  active: boolean;
}

// LIKE treats % and _ as wildcards; a search for "50%" must look for the text.
export const likePattern = (text: string) => `%${text.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

export async function findProducts(
  query: Query,
  who: Who,
  search: { text?: string; category?: string; includeInactive: boolean; limit: number; offset: number },
) {
  const rows = await query(
    `SELECT p.sku, p.name, p.category, p.unit, p.active, p.reorder_point, h.on_hand, count(*) OVER ()::int AS total
     FROM products p
     JOIN stock_on_hand h ON h.org_id = p.org_id AND h.product_id = p.id
     WHERE p.org_id = $1
       AND ($2::text IS NULL OR p.sku ILIKE $2 OR p.name ILIKE $2)
       AND ($3::text IS NULL OR p.category ILIKE $3)
       AND (p.active OR $4)
     ORDER BY p.name, p.id
     LIMIT $5 OFFSET $6`,
    [who.orgId, search.text ? likePattern(search.text) : null, search.category ? likePattern(search.category) : null, search.includeInactive, search.limit, search.offset],
  );
  return {
    total: toNumber(rows[0]?.total),
    products: rows.map((r) => ({
      sku: String(r.sku),
      name: String(r.name),
      category: String(r.category),
      unit: String(r.unit),
      active: Boolean(r.active),
      reorder_point: toNumber(r.reorder_point),
      on_hand: toNumber(r.on_hand),
    })),
  };
}

// The products for these skus, LOCKED (FOR NO KEY UPDATE) in id order when
// `lock` is set. Why the lock, and why in id order: two people saving stock for
// the same products at the same moment must take turns (or both would see "10
// left" and both take 8), and taking the locks in the same order means two
// many-line calls queue up instead of deadlocking. It is the same lock the
// stock_never_below_zero trigger takes (migration 0004).
export async function productsBySku(query: Query, who: Who, skus: string[], lock: boolean): Promise<Map<string, ProductRef>> {
  const rows = await query(
    `SELECT id, sku, name, unit, active FROM products WHERE org_id = $1 AND sku = ANY($2::text[]) ORDER BY id${lock ? " FOR NO KEY UPDATE" : ""}`,
    [who.orgId, skus.map(normalizeSku)],
  );
  return new Map(rows.map((r) => [String(r.sku), { id: toNumber(r.id), sku: String(r.sku), name: String(r.name), unit: String(r.unit), active: Boolean(r.active) }]));
}

async function onHandOf(query: Query, who: Who, ids: number[]): Promise<Map<number, number>> {
  const rows = await query("SELECT product_id, on_hand FROM stock_on_hand WHERE org_id = $1 AND product_id = ANY($2::bigint[])", [who.orgId, ids]);
  return new Map(rows.map((r) => [toNumber(r.product_id), toNumber(r.on_hand)]));
}

// One product in detail: its stock line, every supplier's price, and its last
// movements (so "why is the register different?" can be answered).
export async function productDetail(query: Query, who: Who, rawSku: string, safetyDays: number) {
  const skuText = normalizeSku(rawSku);
  const found = (await productsBySku(query, who, [skuText], false)).get(skuText);
  if (!found) throw notFound("product", skuText, "find_products");
  const [stock] = (await stockRows(query, who, safetyDays, [found.id])).filter((r) => r.productId === found.id);
  const suppliers = await query(
    `SELECT s.name, sp.unit_cost_paisa::text AS unit_cost_paisa, sp.pack_size, sp.preferred, s.lead_time_days
     FROM supplier_products sp
     JOIN suppliers s ON s.org_id = sp.org_id AND s.id = sp.supplier_id
     WHERE sp.org_id = $1 AND sp.product_id = $2
     ORDER BY sp.preferred DESC, sp.unit_cost_paisa`,
    [who.orgId, found.id],
  );
  const movements = await query(
    `SELECT kind, qty_change, reference, created_at
     FROM stock_movements
     WHERE org_id = $1 AND product_id = $2
     ORDER BY created_at DESC, id DESC
     LIMIT 10`,
    [who.orgId, found.id],
  );
  return {
    stock: stock!,
    suppliers: suppliers.map((s) => ({
      supplier: String(s.name),
      unit_cost_rs: paisaToRs(s.unit_cost_paisa),
      pack_size: toNumber(s.pack_size),
      preferred: Boolean(s.preferred),
      lead_time_days: toNumber(s.lead_time_days),
    })),
    recent_movements: movements.map((m) => ({
      kind: String(m.kind),
      qty_change: toNumber(m.qty_change),
      ...(m.reference ? { reference: String(m.reference) } : {}),
      at: new Date(m.created_at as string).toISOString(),
    })),
  };
}

// ---- Stock out (sales at closing time, damage, own use) ----------------------

export type StockOutKind = "sale" | "damage" | "own_use";

export interface StockOutLine {
  sku: string;
  qty: number;
}

export interface StockOutResult {
  kind: StockOutKind;
  reference: string;
  lines: { sku: string; name: string; unit: string; qty: number; before: number; after: number }[];
}

// ALL OR NOTHING: if one line is wrong (unknown sku, more than is on the shelf,
// the same sku twice), nothing is written and the error lists every bad line
// with the stock there is, so the model can fix them all and retry once.
// Stock can never go below zero (PLAN.md change 1): checked here under a lock,
// and again by the database trigger as a backstop.
export async function recordStockOut(query: Query, who: Who, kind: StockOutKind, lines: StockOutLine[], today: string): Promise<StockOutResult> {
  const problems: string[] = repeatedSkus(lines.map((l) => l.sku)).map((s) => `${s}: listed more than once (put the total on one line)`);
  const products = await productsBySku(query, who, lines.map((l) => l.sku), true);
  const onHand = await onHandOf(query, who, [...products.values()].map((p) => p.id));

  const checked = lines.map((l) => {
    const skuText = normalizeSku(l.sku);
    const product = products.get(skuText);
    if (!product) {
      problems.push(`${skuText}: no such product in your shop (look it up with find_products)`);
      return undefined;
    }
    const before = onHand.get(product.id) ?? 0;
    if (l.qty > before) problems.push(`${skuText} (${product.name}): only ${before} ${product.unit} in stock, can't take out ${l.qty}`);
    return { product, qty: l.qty, before };
  });
  if (problems.length) {
    throw new ToolProblem(`Nothing was saved. Fix ${problems.length === 1 ? "this line" : "these lines"} and send all the lines again:\n- ${[...new Set(problems)].join("\n- ")}`);
  }

  const ok = checked.filter((c): c is NonNullable<typeof c> => c !== undefined);
  const reference = `${kind === "sale" ? "closing" : kind.replace("_", "-")}-${today}`;
  // One INSERT for all lines: the trigger checks each with all of them counted.
  await query(
    `INSERT INTO stock_movements (org_id, product_id, qty_change, kind, reference, created_by)
     SELECT $1, x.product_id, -x.qty, $4, $5, $6
     FROM unnest($2::bigint[], $3::int[]) AS x(product_id, qty)`,
    [who.orgId, ok.map((c) => c.product.id), ok.map((c) => c.qty), kind, reference, who.userId],
  );
  return {
    kind,
    reference,
    lines: ok.map((c) => ({ sku: c.product.sku, name: c.product.name, unit: c.product.unit, qty: c.qty, before: c.before, after: c.before - c.qty })),
  };
}

// ---- Shelf counts (register against shelf) -----------------------------------

export interface CountLine {
  sku: string;
  counted: number;
}

export interface CountedLine {
  sku: string;
  name: string;
  unit: string;
  expected: number; // what the register (the ledger) says
  counted: number; // what was on the shelf
  difference: number; // counted - expected
  large: boolean;
}

// A difference big enough that a person should look twice before it is saved
// (a typed 50 instead of 5): at least 5 units AND at least a fifth of what the
// register says. Small differences (a bag here and there) go straight in.
export const isLargeDifference = (expected: number, counted: number) => {
  const diff = Math.abs(counted - expected);
  return diff >= 5 && diff >= Math.ceil(expected * 0.2);
};

async function compareCount(query: Query, who: Who, lines: CountLine[], lock: boolean) {
  const problems: string[] = repeatedSkus(lines.map((l) => l.sku)).map((s) => `${s}: listed more than once`);
  const products = await productsBySku(query, who, lines.map((l) => l.sku), lock);
  const onHand = await onHandOf(query, who, [...products.values()].map((p) => p.id));
  const compared: (CountedLine & { productId: number })[] = [];
  for (const l of lines) {
    const skuText = normalizeSku(l.sku);
    const product = products.get(skuText);
    if (!product) {
      problems.push(`${skuText}: no such product in your shop (look it up with find_products)`);
      continue;
    }
    const expected = Math.max(0, onHand.get(product.id) ?? 0);
    compared.push({
      productId: product.id,
      sku: product.sku,
      name: product.name,
      unit: product.unit,
      expected,
      counted: l.counted,
      difference: l.counted - expected,
      large: isLargeDifference(expected, l.counted),
    });
  }
  if (problems.length) throw new ToolProblem(`Nothing was saved. Fix these lines and send all of them again:\n- ${[...new Set(problems)].join("\n- ")}`);
  return compared;
}

// A look before the count is saved (writes nothing): which lines differ, and
// whether any difference is large enough to ask the person first.
export async function previewCount(query: Query, who: Who, lines: CountLine[]): Promise<CountedLine[]> {
  return (await compareCount(query, who, lines, false)).map(({ productId: _id, ...line }) => line);
}

// Saves the count, ALL OR NOTHING: the count, one line per product (expected
// is a snapshot, so later sales don't change what this count found), and a
// count_adjust movement for each difference, so the register matches the shelf
// from now on and the history shows why.
export async function recordCount(query: Query, who: Who, lines: CountLine[], note: string): Promise<{ countId: number; lines: CountedLine[] }> {
  const compared = await compareCount(query, who, lines, true);
  const [count] = await query("INSERT INTO stock_counts (org_id, counted_by, note) VALUES ($1, $2, $3) RETURNING id", [who.orgId, who.userId, note]);
  const countId = toNumber(count!.id);
  await query(
    `INSERT INTO stock_count_lines (org_id, count_id, product_id, expected, counted)
     SELECT $1, $2, x.product_id, x.expected, x.counted
     FROM unnest($3::bigint[], $4::int[], $5::int[]) AS x(product_id, expected, counted)`,
    [who.orgId, countId, compared.map((c) => c.productId), compared.map((c) => c.expected), compared.map((c) => c.counted)],
  );
  const changed = compared.filter((c) => c.difference !== 0);
  if (changed.length) {
    await query(
      `INSERT INTO stock_movements (org_id, product_id, qty_change, kind, reference, created_by)
       SELECT $1, x.product_id, x.diff, 'count_adjust', $4, $5
       FROM unnest($2::bigint[], $3::int[]) AS x(product_id, diff)`,
      [who.orgId, changed.map((c) => c.productId), changed.map((c) => c.difference), `count-${countId}`, who.userId],
    );
  }
  return { countId, lines: compared.map(({ productId: _id, ...line }) => line) };
}

// "Today" in the shop's time zone, as YYYY-MM-DD (for references like
// closing-2026-12-13). Computed in JavaScript from the settings' zone name,
// which update_company_settings only accepts when the runtime knows it.
export function todayIn(timeZone: string, now: Date = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
}
