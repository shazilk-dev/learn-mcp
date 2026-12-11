import { notFound, ToolProblem, type Query, type Row } from "./db";
import { IN_RANGE, LINES, REVENUE, type DateRange } from "./sales";
import { readSettings } from "./settings";
import { recordOrderEvents } from "./events";

// ---------------------------------------------------------------------------
// Step 06's production tools: page through orders, summarize sales, look up
// ids, and create an order. Same rules as sales.ts: fixed SQL only, values as
// parameters, and `org_id = $1` (the caller's company) in every query, even
// though row-level security also filters every row. Each function receives the
// `query` of ONE forTenant transaction (db.ts), so all its queries see the
// same company and either all of its writes happen or none.
// ---------------------------------------------------------------------------

// ---- list_orders: keyset ("seek") pagination ---------------------------------
//
// OFFSET pagination ("skip 4,000 rows, give me 20") makes the database read and
// throw away 4,000 rows, and a row added meanwhile shifts every page. Keyset
// pagination remembers the LAST row it showed, (order_date, order_id), and asks
// for the rows that come after it in the same order. It costs the same on page
// 1 and on page 200, and the index orders_newest_first (migration 0008)
// serves it directly.

export interface OrderFilters {
  from?: string; // YYYY-MM-DD, inclusive
  to?: string; // YYYY-MM-DD, inclusive
  customerId?: number;
  productId?: number;
}

export interface OrderSummaryRow {
  order_id: string;
  order_date: string;
  customer_id: number;
  customer: string;
  lines: number;
  total: number;
}

// Where the previous page stopped, plus a fingerprint of its filters.
interface Cursor {
  d: string; // order_date of the last row shown
  id: string; // order_id of the last row shown
  f: string; // fingerprint of the filters it was made for
}

// A short, stable fingerprint of the filters. Not a secret (row-level security
// stops a hand-made cursor from reaching another company anyway); it only
// catches a cursor reused with DIFFERENT filters, which would skip or repeat rows.
function fingerprint(f: OrderFilters): string {
  const text = JSON.stringify([f.from ?? "", f.to ?? "", f.customerId ?? "", f.productId ?? ""]);
  let h = 0x811c9dc5; // FNV-1a, 32 bit
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193) >>> 0;
  return h.toString(36);
}

const base64url = (s: string) => btoa(s).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
const fromBase64url = (s: string) => atob(s.replaceAll("-", "+").replaceAll("_", "/"));

export function encodeCursor(last: { order_date: string; order_id: string }, filters: OrderFilters): string {
  return base64url(JSON.stringify({ d: last.order_date, id: last.order_id, f: fingerprint(filters) } satisfies Cursor));
}

const BAD_CURSOR = "This cursor is not valid for these filters. Call list_orders again without a cursor to start from the first page.";

export function decodeCursor(cursor: string, filters: OrderFilters): Cursor {
  let parsed: unknown;
  try {
    parsed = JSON.parse(fromBase64url(cursor));
  } catch {
    throw new ToolProblem(BAD_CURSOR);
  }
  const c = parsed as Partial<Cursor> | null;
  const ok =
    typeof c?.d === "string" && /^\d{4}-\d{2}-\d{2}$/.test(c.d) &&
    typeof c.id === "string" && /^SO-[0-9]{4,}$/.test(c.id) &&
    c.f === fingerprint(filters);
  if (!ok) throw new ToolProblem(BAD_CURSOR);
  return c as Cursor;
}

// One page of orders, newest first. Asks for limit + 1 rows: if the extra row
// comes back there IS a next page, and we drop it from this one.
export const LIST_ORDERS_SQL = `
SELECT o.order_id,
       to_char(o.order_date, 'YYYY-MM-DD') AS order_date,
       o.customer_id::int AS customer_id,
       cu.name AS customer,
       count(*)::int AS lines,
       ${REVENUE} AS total
FROM orders o
JOIN customers   cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
JOIN order_items i  ON i.org_id  = o.org_id AND i.order_id   = o.order_id
WHERE o.org_id = $1
  AND o.order_date >= $2::date AND o.order_date <= $3::date
  AND ($4::bigint IS NULL OR o.customer_id = $4::bigint)
  AND ($5::bigint IS NULL OR EXISTS (
        SELECT 1 FROM order_items x
        WHERE x.org_id = o.org_id AND x.order_id = o.order_id AND x.product_id = $5::bigint))
  AND ($6::date IS NULL OR (o.order_date, o.order_id) < ($6::date, $7::text))
GROUP BY o.org_id, o.order_id, o.order_date, o.customer_id, cu.name
ORDER BY o.order_date DESC, o.order_id DESC
LIMIT $8`;

export async function listOrders(query: Query, orgId: string, filters: OrderFilters, limit: number, cursor?: string) {
  const after = cursor ? decodeCursor(cursor, filters) : undefined;
  const rows = (await query(LIST_ORDERS_SQL, [
    orgId,
    filters.from ?? "1900-01-01",
    filters.to ?? "9999-12-31",
    filters.customerId ?? null,
    filters.productId ?? null,
    after?.d ?? null,
    after?.id ?? null,
    limit + 1,
  ])) as unknown as OrderSummaryRow[];
  const page = rows.slice(0, limit);
  const last = page.at(-1);
  const nextCursor = rows.length > limit && last ? encodeCursor(last, filters) : null;
  const pageTotal = Math.round(page.reduce((sum, r) => sum + r.total, 0) * 100) / 100;
  return { orders: page, nextCursor, pageTotal };
}

// ---- one order by its number (the order resource) ------------------------------

export const GET_ORDER_SQL = `
SELECT o.order_id, to_char(o.order_date, 'YYYY-MM-DD') AS order_date,
       o.customer_id::int AS customer_id, cu.name AS customer,
       i.line_no::int AS line_no, i.product_id::int AS product_id, p.name AS product,
       i.quantity::int AS quantity, i.unit_price::float8 AS unit_price
FROM orders o
JOIN customers   cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
JOIN order_items i  ON i.org_id  = o.org_id AND i.order_id   = o.order_id
JOIN products    p  ON p.org_id  = i.org_id AND p.product_id = i.product_id
WHERE o.org_id = $1 AND o.order_id = $2
ORDER BY i.line_no`;

// One answer for a missing order and for another company's order, used by the
// get_order tool and the order resource: the reply can't reveal which it was.
export const NO_SUCH_ORDER = "No order with that number in your company.";
export const ORDER_NUMBER = /^SO-[0-9]{4,10}$/;

export async function getOrder(query: Query, orgId: string, orderId: string) {
  const rows = await query(GET_ORDER_SQL, [orgId, orderId]);
  const [first] = rows;
  if (!first) return null; // missing, or another company's: the same answer
  const lines = rows.map((r) => ({
    line_no: Number(r.line_no),
    product_id: Number(r.product_id),
    product: String(r.product),
    quantity: Number(r.quantity),
    unit_price: Number(r.unit_price),
    line_total: Math.round(Number(r.quantity) * Number(r.unit_price) * 100) / 100,
  }));
  return {
    order_id: String(first.order_id),
    order_date: String(first.order_date),
    customer_id: Number(first.customer_id),
    customer: String(first.customer),
    lines,
    total: Math.round(lines.reduce((s, l) => s + l.line_total, 0) * 100) / 100,
  };
}

// ---- get_sales_summary: totals grouped one way --------------------------------
//
// A summary answers "how are we doing?" in a few rows instead of hundreds:
// the top N groups, ONE "everything else" row, and the grand total, so the
// numbers always add up and the model's context stays small.

export const GROUPINGS = ["month", "product", "customer"] as const;
export type Grouping = (typeof GROUPINGS)[number];
export const MAX_MONTHS = 36;

const SUMMARY_SQL: Record<Grouping, string> = {
  // Months come newest first so LIMIT keeps the most recent ones; the caller
  // puts them back in calendar order.
  month: `
SELECT to_char(o.order_date, 'YYYY-MM') AS label,
       NULL::int AS id,
       count(DISTINCT o.order_id)::int AS orders,
       sum(i.quantity)::int AS units,
       ${REVENUE} AS revenue,
       count(*) OVER ()::int AS groups
${LINES}
WHERE ${IN_RANGE}
GROUP BY 1
ORDER BY 1 DESC
LIMIT $4`,
  product: `
SELECT p.name AS label,
       p.product_id::int AS id,
       count(DISTINCT o.order_id)::int AS orders,
       sum(i.quantity)::int AS units,
       ${REVENUE} AS revenue,
       count(*) OVER ()::int AS groups
${LINES}
JOIN products p ON p.org_id = i.org_id AND p.product_id = i.product_id
WHERE ${IN_RANGE}
GROUP BY p.product_id, p.name
ORDER BY revenue DESC, label
LIMIT $4`,
  customer: `
SELECT cu.name AS label,
       cu.customer_id::int AS id,
       count(DISTINCT o.order_id)::int AS orders,
       sum(i.quantity)::int AS units,
       ${REVENUE} AS revenue,
       count(*) OVER ()::int AS groups
${LINES}
JOIN customers cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
WHERE ${IN_RANGE}
GROUP BY cu.customer_id, cu.name
ORDER BY revenue DESC, label
LIMIT $4`,
};

export const SUMMARY_TOTAL_SQL = `
SELECT count(DISTINCT o.order_id)::int AS orders,
       coalesce(sum(i.quantity), 0)::int AS units,
       coalesce(${REVENUE}, 0)::float8 AS revenue
${LINES}
WHERE ${IN_RANGE}`;

export interface SummaryRow {
  label: string;
  id: number | null;
  orders: number | null; // null on "everything else": one order can span several groups
  units: number;
  revenue: number;
}

export async function salesSummary(query: Query, orgId: string, groupBy: Grouping, range: DateRange, top: number) {
  const limit = groupBy === "month" ? MAX_MONTHS : top;
  // One after another: a transaction is ONE connection, which runs one query at
  // a time (pg 9 will refuse a second query while one is running).
  const groups = await query(SUMMARY_SQL[groupBy], [orgId, range.from, range.to, limit]);
  const [total] = await query(SUMMARY_TOTAL_SQL, [orgId, range.from, range.to]);
  const rows: SummaryRow[] = groups.map((g) => ({
    label: String(g.label),
    id: g.id === null ? null : Number(g.id),
    orders: Number(g.orders),
    units: Number(g.units),
    revenue: Number(g.revenue),
  }));
  if (groupBy === "month") rows.reverse(); // back to calendar order
  const totals = { orders: Number(total?.orders ?? 0), units: Number(total?.units ?? 0), revenue: Number(total?.revenue ?? 0) };
  const groupCount = Number(groups[0]?.groups ?? 0);
  const hidden = groupCount - rows.length;
  if (hidden > 0) {
    const round2 = (n: number) => Math.round(n * 100) / 100;
    rows.push({
      label: `everything else (${hidden} more ${groupBy === "month" ? "months" : `${groupBy}s`})`,
      id: null,
      orders: null,
      units: totals.units - rows.reduce((s, r) => s + r.units, 0),
      revenue: round2(totals.revenue - rows.reduce((s, r) => s + r.revenue, 0)),
    });
  }
  return { rows, totals, groupCount };
}

// ---- find_customers_and_products: names -> ids ----------------------------------

// ILIKE treats % and _ as wildcards; escape them so "50%" means the text "50%".
const likePattern = (text: string) => `%${text.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

export const FIND_CUSTOMERS_SQL = `
SELECT customer_id::int AS id, name, city
FROM customers
WHERE org_id = $1 AND (name ILIKE $2 OR email ILIKE $2 OR city ILIKE $2)
ORDER BY name
LIMIT 10`;

export const FIND_PRODUCTS_SQL = `
SELECT p.product_id::int AS id, p.name, c.name AS category, p.list_price::float8 AS list_price
FROM products p
JOIN categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
WHERE p.org_id = $1 AND (p.name ILIKE $2 OR c.name ILIKE $2)
ORDER BY p.name
LIMIT 10`;

export async function findCustomersAndProducts(query: Query, orgId: string, text: string) {
  const pattern = likePattern(text.trim());
  const customers = await query(FIND_CUSTOMERS_SQL, [orgId, pattern]);
  const products = await query(FIND_PRODUCTS_SQL, [orgId, pattern]);
  return { customers, products };
}

// ---- create_order: one transaction, all or nothing ------------------------------

export interface NewOrder {
  customerId: number;
  orderDate: string; // YYYY-MM-DD, already checked: not in the future
  lines: { productId: number; quantity: number }[];
  draftId?: string; // set by submit_draft (step 11), so a retry finds this order
}

export const FIND_CUSTOMER_SQL = `SELECT customer_id::int AS id, name FROM customers WHERE org_id = $1 AND customer_id = $2::bigint`;
export const FIND_ORDER_PRODUCTS_SQL = `SELECT product_id::int AS id, name FROM products WHERE org_id = $1 AND product_id = ANY($2::bigint[])`;

// The company's next order number. The first INSERT creates the company's
// counter (starting after its highest existing SO- number) only if it isn't
// there yet. The UPDATE then takes the next number and LOCKS this company's
// counter row until COMMIT, so two orders created at the same moment wait for
// each other and can never get the same number.
export const START_COUNTER_SQL = `
INSERT INTO order_counters (org_id, next_no)
SELECT $1, coalesce(max(substring(order_id FROM 4)::int), 0) + 1 FROM orders WHERE org_id = $1
ON CONFLICT (org_id) DO NOTHING`;
export const NEXT_NUMBER_SQL = `UPDATE order_counters SET next_no = next_no + 1 WHERE org_id = $1 RETURNING next_no - 1 AS n`;

export const INSERT_ORDER_SQL = `
INSERT INTO orders (org_id, order_id, customer_id, order_date, created_by, draft_id)
VALUES ($1, $2, $3::bigint, $4::date, $5, $6)`;

// How many orders this company has ENTERED today (UTC), through create_order.
// Imported and seeded orders have no created_by, so they never count.
export const COUNT_TODAY_SQL = `
SELECT count(*)::int AS n
FROM orders
WHERE org_id = $1 AND created_by IS NOT NULL
  AND created_at >= date_trunc('day', now() AT TIME ZONE 'utc') AT TIME ZONE 'utc'`;

// unit_price is COPIED from today's list_price on purpose (step 05's design):
// the order keeps the price actually charged even if the catalog changes later.
export const INSERT_ITEMS_SQL = `
INSERT INTO order_items (org_id, order_id, line_no, product_id, quantity, unit_price)
SELECT $1, $2, l.line_no, p.product_id, l.quantity, p.list_price
FROM unnest($3::bigint[], $4::int[]) WITH ORDINALITY AS l(product_id, quantity, line_no)
JOIN products p ON p.org_id = $1 AND p.product_id = l.product_id
RETURNING line_no::int AS line_no, product_id::int AS product_id, quantity, unit_price::float8 AS unit_price`;

export async function createOrder(query: Query, orgId: string, userId: string, order: NewOrder) {
  // 1. Check every id BEFORE writing anything. A missing id and another
  //    company's id both come back as "no row" here, and get the same message.
  const [customer] = await query(FIND_CUSTOMER_SQL, [orgId, order.customerId]);
  if (!customer) throw notFound("customer", order.customerId);
  const productIds = order.lines.map((l) => l.productId);
  const names = new Map((await query(FIND_ORDER_PRODUCTS_SQL, [orgId, productIds])).map((r) => [Number(r.id), String(r.name)]));
  const missing = productIds.find((id) => !names.has(id));
  if (missing !== undefined) throw notFound("product", missing);

  // The limit is read from the database, never from the KV cache: a limit that
  // was just lowered must apply now.
  // Step 15 also needs the currency and the sales threshold for the events.
  const settings = await readSettings(query, orgId);
  const dailyLimit = settings.daily_order_limit;

  // 2. Take the next order number. This is deliberately AFTER every check and
  //    every lookup: the counter row stays locked until COMMIT, and orders for
  //    the same company queue up behind it, so the less we do while holding it
  //    the faster they all get through (four more queries: the count, the
  //    order, its lines, COMMIT).
  await query(START_COUNTER_SQL, [orgId]);
  const [next] = await query(NEXT_NUMBER_SQL, [orgId]);
  // Counted while holding that lock, so two orders at the same moment can't
  // both take the last place. Refusing rolls the number back too.
  const [today] = await query(COUNT_TODAY_SQL, [orgId]);
  if (Number(today?.n ?? 0) >= dailyLimit) {
    throw new ToolProblem(
      `Your company's limit of ${dailyLimit} new orders per day is reached. Try again tomorrow (UTC), or ask an admin to raise daily_order_limit with update_company_settings.`,
    );
  }
  const orderId = `SO-${String(next?.n).padStart(4, "0")}`;

  // 3. Write the order and its lines. Any failure here throws, and forTenant
  //    rolls the whole transaction back: no order without lines, no lost number.
  await query(INSERT_ORDER_SQL, [orgId, orderId, order.customerId, order.orderDate, userId, order.draftId ?? null]);
  const items = (await query(INSERT_ITEMS_SQL, [
    orgId,
    orderId,
    productIds,
    order.lines.map((l) => l.quantity),
  ])) as Array<Row & { line_no: number; product_id: number; quantity: number; unit_price: number }>;
  if (items.length !== order.lines.length) throw new Error("order lines were not all written"); // rolls back

  const lines = items
    .sort((a, b) => a.line_no - b.line_no)
    .map((i) => ({
      line_no: i.line_no,
      product_id: i.product_id,
      product: names.get(i.product_id) ?? "",
      quantity: i.quantity,
      unit_price: i.unit_price,
      line_total: Math.round(i.quantity * i.unit_price * 100) / 100,
    }));
  const total = Math.round(lines.reduce((s, l) => s + l.line_total, 0) * 100) / 100;

  // 4. Step 15: the order's events, in the SAME transaction (the outbox). A
  //    rollback after this point takes them back too; a commit keeps both.
  await recordOrderEvents(query, orgId, { order_id: orderId, order_date: order.orderDate, customer: String(customer.name), total, lines }, settings);
  return {
    order_id: orderId,
    order_date: order.orderDate,
    customer_id: Number(customer.id),
    customer: String(customer.name),
    lines,
    total,
  };
}

// ---- submit_draft: the draft's order, exactly once (step 11) --------------------

// Two submits of the SAME draft must not run side by side: both would see "no
// order yet". This lock makes the second wait until the first has committed.
// It is released automatically at COMMIT or ROLLBACK.
export const LOCK_DRAFT_SQL = `SELECT pg_advisory_xact_lock(hashtextextended($1::text || ':' || $2::text, 0))`;
export const FIND_DRAFT_ORDER_SQL = `SELECT order_id FROM orders WHERE org_id = $1 AND draft_id = $2`;

// Creates the order for a draft, or returns the one it already became. Runs
// inside ONE forTenant transaction, like createOrder.
export async function orderFromDraft(query: Query, orgId: string, userId: string, order: NewOrder & { draftId: string }) {
  await query(LOCK_DRAFT_SQL, [orgId, order.draftId]);
  const [existing] = await query(FIND_DRAFT_ORDER_SQL, [orgId, order.draftId]);
  if (existing) {
    const saved = await getOrder(query, orgId, String(existing.order_id));
    if (!saved) throw new Error("the draft's order could not be read back");
    return { order: saved, alreadySaved: true };
  }
  return { order: await createOrder(query, orgId, userId, order), alreadySaved: false };
}

// ---- view_draft: names and today's prices for the ids in a draft ----------------

export const DRAFT_PRODUCTS_SQL = `
SELECT product_id::int AS id, name, list_price::float8 AS list_price
FROM products
WHERE org_id = $1 AND product_id = ANY($2::bigint[])`;
