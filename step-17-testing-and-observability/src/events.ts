import type { Query, Row } from "./db";
import {
  cutName,
  encodeCursor,
  thresholdCrossed,
  thresholdOnceKey,
  type EventName,
  type OrderCreatedData,
  type ThresholdReachedData,
} from "./event-rules";

// ---------------------------------------------------------------------------
// Step 15: the event OUTBOX in Neon (migration 0018). Every function gets the
// `query` of ONE forTenant transaction, so row-level security already limits
// it to the caller's company, and `org_id = $1` says so again in every query.
// ---------------------------------------------------------------------------

// The company's next event number. The row stays locked until COMMIT, so the
// company's events commit in number order (see migration 0018).
export const NEXT_EVENT_SEQ_SQL = `
INSERT INTO event_counters (org_id, last_seq) VALUES ($1, 1)
ON CONFLICT (org_id) DO UPDATE SET last_seq = event_counters.last_seq + 1
RETURNING last_seq::float8 AS seq`;

export const INSERT_EVENT_SQL = `
INSERT INTO event_outbox (org_id, seq, name, data, once_key)
VALUES ($1, $2, $3, $4::jsonb, $5)
ON CONFLICT DO NOTHING
RETURNING event_id::text AS event_id`;

export const ONCE_EXISTS_SQL = `SELECT 1 AS found FROM event_outbox WHERE org_id = $1 AND once_key = $2`;

// This month's sales (by order date) including the order just written.
export const MONTH_TOTAL_SQL = `
SELECT coalesce(sum(i.quantity * i.unit_price), 0)::float8 AS total
FROM orders o
JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
WHERE o.org_id = $1
  AND o.order_date >= date_trunc('month', $2::date)
  AND o.order_date <  date_trunc('month', $2::date) + interval '1 month'`;

async function addEvent(query: Query, orgId: string, name: EventName, data: object, onceKey: string | null = null): Promise<string | null> {
  // An event that may happen only once and already did: nothing to do, and no
  // event number used up.
  if (onceKey && (await query(ONCE_EXISTS_SQL, [orgId, onceKey])).length > 0) return null;
  const [next] = await query(NEXT_EVENT_SEQ_SQL, [orgId]);
  const [row] = await query(INSERT_EVENT_SQL, [orgId, Number(next?.seq), name, JSON.stringify(data), onceKey]);
  return row ? String(row.event_id) : null;
}

export interface SavedOrder {
  order_id: string;
  order_date: string;
  customer: string;
  total: number;
  lines: unknown[];
}

// Called by createOrder INSIDE the order's transaction (orders.ts). If the
// order rolls back, these rows roll back with it; if it commits, they commit.
export async function recordOrderEvents(query: Query, orgId: string, order: SavedOrder, settings: { currency: string; sales_threshold: number }) {
  const created: OrderCreatedData = {
    order_id: order.order_id,
    order_date: order.order_date,
    customer: cutName(order.customer),
    total: order.total,
    currency: settings.currency,
    line_count: order.lines.length,
  };
  const events = [await addEvent(query, orgId, "order.created", created)];

  events.push(await recordThreshold(query, orgId, order.order_date, order.total, order.order_id, settings));
  return events.filter((id): id is string => id !== null);
}

type ThresholdSettings = { currency: string; sales_threshold: number };

// "Did what we just wrote take this month over the threshold?" `added` is how
// much this transaction added to the month of `orderDate`.
async function recordThreshold(query: Query, orgId: string, orderDate: string, added: number, orderId: string, settings: ThresholdSettings) {
  if (!(settings.sales_threshold > 0)) return null;
  const [row] = await query(MONTH_TOTAL_SQL, [orgId, orderDate]);
  const monthTotal = Math.round(Number(row?.total ?? 0) * 100) / 100;
  if (!thresholdCrossed(settings.sales_threshold, monthTotal, added)) return null;
  const month = orderDate.slice(0, 7);
  const reached: ThresholdReachedData = { month, total: monthTotal, threshold: settings.sales_threshold, currency: settings.currency, order_id: orderId };
  return addEvent(query, orgId, "sales.threshold_reached", reached, thresholdOnceKey(month, settings.sales_threshold));
}

// What a bulk import added to the current month, and its last order there.
export const IMPORTED_THIS_MONTH_SQL = `
SELECT coalesce(sum(i.quantity * i.unit_price), 0)::float8 AS added, max(o.order_id) AS order_id
FROM orders o
JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
WHERE o.org_id = $1 AND o.order_id = ANY($2::text[])
  AND o.order_date >= date_trunc('month', $3::date)
  AND o.order_date <  date_trunc('month', $3::date) + interval '1 month'`;

// Step 12's bulk import also changes sales, so it can cross the threshold too.
// It sends no order.created: hundreds of old rows are history, not news. And
// only the CURRENT month is checked, for the same reason.
export async function recordImportThreshold(query: Query, orgId: string, orderIds: string[], today: string, settings: ThresholdSettings): Promise<boolean> {
  if (!(settings.sales_threshold > 0)) return false;
  const [row] = await query(IMPORTED_THIS_MONTH_SQL, [orgId, orderIds, today]);
  const added = Math.round(Number(row?.added ?? 0) * 100) / 100;
  if (added <= 0) return false;
  return (await recordThreshold(query, orgId, today, added, String(row!.order_id), settings)) !== null;
}

// ---- reading the outbox ----------------------------------------------------

export interface Occurrence {
  eventId: string;
  name: EventName;
  timestamp: string;
  data: Record<string, unknown>;
  cursor: string;
}
export interface OutboxRow extends Occurrence {
  seq: number;
}

const toOccurrence = (r: Row): OutboxRow => {
  const seq = Number(r.seq);
  return {
    seq,
    eventId: String(r.event_id),
    name: r.name as EventName,
    timestamp: new Date(r.created_at as string | Date).toISOString(),
    data: (typeof r.data === "string" ? JSON.parse(r.data) : r.data) as Record<string, unknown>,
    cursor: encodeCursor(seq),
  };
};

const COLUMNS = `seq::float8 AS seq, event_id::text AS event_id, name, data, created_at`;

// Events of one name after event number `afterSeq`, oldest first. `since`
// (optional) leaves out older ones (the client's maxAgeMs).
export const EVENTS_AFTER_SQL = `
SELECT ${COLUMNS} FROM event_outbox
WHERE org_id = $1 AND name = $2 AND seq > $3 AND ($4::timestamptz IS NULL OR created_at >= $4)
ORDER BY seq
LIMIT $5`;

export async function eventsAfter(query: Query, orgId: string, name: EventName, afterSeq: number, limit: number, since: Date | null = null) {
  return (await query(EVENTS_AFTER_SQL, [orgId, name, afterSeq, since?.toISOString() ?? null, limit])).map(toOccurrence);
}

// The newest event of this name, after `afterSeq`, that is older than `since`
// (null: none). A subscription resuming with maxAgeMs starts after it.
export const LAST_OLDER_SQL = `SELECT max(seq)::float8 AS seq FROM event_outbox WHERE org_id = $1 AND name = $2 AND seq > $3 AND created_at < $4`;
export async function lastSeqBefore(query: Query, orgId: string, name: EventName, afterSeq: number, since: Date): Promise<number | null> {
  const [row] = await query(LAST_OLDER_SQL, [orgId, name, afterSeq, since.toISOString()]);
  return row?.seq === null || row?.seq === undefined ? null : Number(row.seq);
}

// Did maxAgeMs make us skip any event the client had not seen? Then the poll
// says truncated: true, so the client knows there is a gap.
export const SKIPPED_SQL = `SELECT 1 AS skipped FROM event_outbox WHERE org_id = $1 AND name = $2 AND seq > $3 AND created_at < $4 LIMIT 1`;
export async function skippedOlder(query: Query, orgId: string, name: EventName, afterSeq: number, since: Date) {
  return (await query(SKIPPED_SQL, [orgId, name, afterSeq, since.toISOString()])).length > 0;
}

// "Now" in the company's stream: a new subscriber (cursor null) starts here.
export const LATEST_SEQ_SQL = `SELECT coalesce(max(seq), 0)::float8 AS seq FROM event_outbox WHERE org_id = $1`;
export async function latestSeq(query: Query, orgId: string): Promise<number> {
  const [row] = await query(LATEST_SEQ_SQL, [orgId]);
  return Number(row?.seq ?? 0);
}

// The newest events first, for list_recent_events (the fallback tool).
export const RECENT_EVENTS_SQL = `
SELECT ${COLUMNS} FROM event_outbox
WHERE org_id = $1 AND ($2::text IS NULL OR name = $2)
ORDER BY seq DESC
LIMIT $3`;
export async function recentEvents(query: Query, orgId: string, name: EventName | null, limit: number) {
  return (await query(RECENT_EVENTS_SQL, [orgId, name, limit])).map(toOccurrence);
}
