import type { Query } from "./db";
import { checkRow, quoted, type CheckedRow, type ImportRow } from "./import-rules";
import { recordImportThreshold } from "./events";
import { START_COUNTER_SQL } from "./orders";
import { readSettings } from "./settings";

// Step 12's database work. Same rules as orders.ts: fixed SQL, values as
// parameters, `org_id = $1` in every query on top of row-level security, and
// every function runs inside ONE forTenant transaction.

// Two deliveries of the same message must not run side by side: both would see
// "row 7 not done yet". This lock makes the second wait for the first COMMIT.
export const LOCK_IMPORT_SQL = `SELECT pg_advisory_xact_lock(hashtextextended('import:' || $1::text || ':' || $2::text, 0))`;

export const FIND_IMPORT_SQL = `SELECT created_by, refused_reason FROM imports WHERE org_id = $1 AND import_id = $2`;
export const DONE_ROWS_SQL = `SELECT row_no FROM import_rows WHERE org_id = $1 AND import_id = $2 AND row_no = ANY($3::int[])`;
export const REFUSE_SQL = `UPDATE imports SET refused_reason = $3 WHERE org_id = $1 AND import_id = $2 AND refused_reason IS NULL`;

export const CUSTOMERS_BY_NAME_SQL = `
SELECT customer_id::int AS id, lower(name) AS name FROM customers WHERE org_id = $1 AND lower(name) = ANY($2::text[])`;
export const PRODUCTS_BY_NAME_SQL = `
SELECT product_id::int AS id, lower(name) AS name FROM products WHERE org_id = $1 AND lower(name) = ANY($2::text[])`;

// Takes a whole BLOCK of order numbers at once, with the same row lock that
// create_order uses, so an import and a person ordering never share a number.
export const NEXT_NUMBERS_SQL = `UPDATE order_counters SET next_no = next_no + $2::int WHERE org_id = $1 RETURNING next_no - $2::int AS n`;

// created_by stays NULL, like the demo data: imported history is not an order
// "entered today", so it does not use up the company's daily order limit. Who
// imported it is recorded on the `imports` row.
export const INSERT_ORDERS_SQL = `
INSERT INTO orders (org_id, order_id, customer_id, order_date)
SELECT $1, o.order_id, o.customer_id, o.order_date
FROM unnest($2::text[], $3::bigint[], $4::date[]) AS o(order_id, customer_id, order_date)`;
export const INSERT_ITEMS_SQL = `
INSERT INTO order_items (org_id, order_id, line_no, product_id, quantity, unit_price)
SELECT $1, i.order_id, 1, p.product_id, i.quantity, coalesce(i.unit_price, p.list_price)
FROM unnest($2::text[], $3::bigint[], $4::int[], $5::numeric[]) AS i(order_id, product_id, quantity, unit_price)
JOIN products p ON p.org_id = $1 AND p.product_id = i.product_id`;
export const INSERT_ROWS_SQL = `
INSERT INTO import_rows (org_id, import_id, row_no, status, order_id, reason)
SELECT $1, $2, r.row_no, r.status, r.order_id, r.reason
FROM unnest($3::int[], $4::text[], $5::text[], $6::text[]) AS r(row_no, status, order_id, reason)
ON CONFLICT (org_id, import_id, row_no) DO NOTHING`;

interface Outcome {
  n: number;
  orderId: string | null;
  reason: string | null;
}

async function saveOutcomes(query: Query, orgId: string, importId: string, outcomes: Outcome[]) {
  if (outcomes.length === 0) return;
  await query(INSERT_ROWS_SQL, [
    orgId,
    importId,
    outcomes.map((o) => o.n),
    outcomes.map((o) => (o.orderId ? "imported" : "failed")),
    outcomes.map((o) => o.orderId),
    outcomes.map((o) => o.reason),
  ]);
}

// Takes the lock and returns the rows of this message that still need doing.
// null: nothing may be written (no such import for this company and user).
async function openBatch(query: Query, orgId: string, userId: string, importId: string, rows: ImportRow[]) {
  await query(LOCK_IMPORT_SQL, [orgId, importId]);
  const [found] = await query(FIND_IMPORT_SQL, [orgId, importId]);
  // Another company's import is invisible here (row-level security), and an
  // envelope naming someone who did not start it is not believed.
  if (!found || found.created_by !== userId) return null;
  const done = new Set((await query(DONE_ROWS_SQL, [orgId, importId, rows.map((r) => r.n)])).map((r) => Number(r.row_no)));
  return { refused: found.refused_reason !== null && found.refused_reason !== undefined, pending: rows.filter((r) => !done.has(r.n)) };
}

export type BatchResult =
  // wake: this batch wrote an event, so the delivery should run after COMMIT.
  | { outcome: "written"; imported: number; failed: number; wake?: boolean }
  | { outcome: "refused" | "unknown_import" };

const NOT_ALLOWED =
  "Stopped: the person who started this import is no longer allowed to import (removed from the company or no longer an admin). Rows not yet written were not imported.";

// One queue message. `mayImport` asks the sign-in database, at this moment,
// whether the person may still import; it is called right before writing.
export async function importBatch(
  query: Query,
  orgId: string,
  userId: string,
  importId: string,
  rows: ImportRow[],
  mayImport: () => Promise<boolean>,
  todayIso: string,
): Promise<BatchResult> {
  const batch = await openBatch(query, orgId, userId, importId, rows);
  if (!batch) return { outcome: "unknown_import" };
  if (batch.refused) return { outcome: "refused" };
  if (!(await mayImport())) {
    await query(REFUSE_SQL, [orgId, importId, NOT_ALLOWED]);
    return { outcome: "refused" };
  }

  const outcomes: Outcome[] = [];
  const checked: CheckedRow[] = [];
  for (const row of batch.pending) {
    const result = checkRow(row, todayIso);
    if (result.ok) checked.push(result.row);
    else outcomes.push({ n: row.n, orderId: null, reason: result.reason });
  }

  // Names to ids, one query each for the whole batch. A name can match twice.
  const lookup = async (sql: string, names: string[]) => {
    const found = new Map<string, number[]>();
    if (names.length === 0) return found;
    for (const r of await query(sql, [orgId, [...new Set(names.map((n) => n.toLowerCase()))]])) {
      const key = String(r.name);
      found.set(key, [...(found.get(key) ?? []), Number(r.id)]);
    }
    return found;
  };
  const customers = await lookup(CUSTOMERS_BY_NAME_SQL, checked.map((r) => r.customer));
  const products = await lookup(PRODUCTS_BY_NAME_SQL, checked.map((r) => r.product));

  const ready: (CheckedRow & { customerId: number; productId: number })[] = [];
  for (const row of checked) {
    const c = customers.get(row.customer.toLowerCase()) ?? [];
    const p = products.get(row.product.toLowerCase()) ?? [];
    const problem =
      c.length !== 1
        ? `${c.length ? "More than one customer is" : "No customer is"} named ${quoted(row.customer)} in your company.`
        : p.length !== 1
          ? `${p.length ? "More than one product is" : "No product is"} named ${quoted(row.product)} in your company.`
          : null;
    if (problem) outcomes.push({ n: row.n, orderId: null, reason: problem });
    else ready.push({ ...row, customerId: c[0]!, productId: p[0]! });
  }

  const imported = ready.length;
  const failed = outcomes.length;
  let wake = false;
  if (ready.length) {
    await query(START_COUNTER_SQL, [orgId]);
    const [next] = await query(NEXT_NUMBERS_SQL, [orgId, ready.length]);
    const ids = ready.map((_, i) => `SO-${String(Number(next?.n) + i).padStart(4, "0")}`);
    await query(INSERT_ORDERS_SQL, [orgId, ids, ready.map((r) => r.customerId), ready.map((r) => r.orderDate)]);
    await query(INSERT_ITEMS_SQL, [orgId, ids, ready.map((r) => r.productId), ready.map((r) => r.quantity), ready.map((r) => r.unitPrice)]);
    ready.forEach((r, i) => outcomes.push({ n: r.n, orderId: ids[i]!, reason: null }));
    // Step 15: in the same transaction as the orders (the outbox).
    wake = await recordImportThreshold(query, orgId, ids, todayIso, await readSettings(query, orgId));
  }
  await saveOutcomes(query, orgId, importId, outcomes);
  return { outcome: "written", imported, failed, ...(wake ? { wake } : {}) };
}

export const NO_PLAN = "Stopped: the company's plan no longer includes imports (cancelled or changed). Rows not yet written were not imported.";

// Step 20: the plan stopped covering imports while this batch waited.
export async function refuseForPlan(query: Query, orgId: string, userId: string, importId: string, rows: ImportRow[]): Promise<BatchResult> {
  const batch = await openBatch(query, orgId, userId, importId, rows);
  if (!batch) return { outcome: "unknown_import" };
  if (!batch.refused) await query(REFUSE_SQL, [orgId, importId, NO_PLAN]);
  return { outcome: "refused" };
}

export const GAVE_UP = "This row could not be processed after several tries (the database or the service was not reachable). Import it again.";

// The dead-letter queue: the message ran out of retries. Its rows that were not
// written are marked failed, so the import can finish.
export async function giveUpBatch(query: Query, orgId: string, userId: string, importId: string, rows: ImportRow[]): Promise<BatchResult> {
  const batch = await openBatch(query, orgId, userId, importId, rows);
  if (!batch) return { outcome: "unknown_import" };
  if (batch.refused) return { outcome: "refused" };
  await saveOutcomes(query, orgId, importId, batch.pending.map((r) => ({ n: r.n, orderId: null, reason: GAVE_UP })));
  return { outcome: "written", imported: 0, failed: batch.pending.length };
}

// ---- Starting an import (the tool) -------------------------------------------

// Serialises two identical calls, so the second one sees the first's import.
export const LOCK_CSV_SQL = `SELECT pg_advisory_xact_lock(hashtextextended('csv:' || $1::text || ':' || $2::text, 0))`;
// The same file from the same person is "already started", unless that attempt
// was stopped or finished without importing anything (then it may be retried).
export const FIND_SAME_CSV_SQL = `
SELECT i.import_id, i.total_rows::int AS total_rows
FROM imports i
WHERE i.org_id = $1 AND i.created_by = $2 AND i.csv_sha256 = $3 AND i.refused_reason IS NULL
  AND (i.total_rows > (SELECT count(*) FROM import_rows r WHERE r.org_id = $1 AND r.import_id = i.import_id)
       OR EXISTS (SELECT 1 FROM import_rows r WHERE r.org_id = $1 AND r.import_id = i.import_id AND r.status = 'imported'))
ORDER BY i.created_at DESC
LIMIT 1`;
export const INSERT_IMPORT_SQL = `
INSERT INTO imports (org_id, import_id, created_by, csv_sha256, total_rows)
VALUES ($1, $2, $3, $4, $5)`;

export async function startImport(query: Query, orgId: string, userId: string, importId: string, sha256: string, totalRows: number) {
  await query(LOCK_CSV_SQL, [orgId, sha256]);
  const [same] = await query(FIND_SAME_CSV_SQL, [orgId, userId, sha256]);
  if (same) return { importId: String(same.import_id), totalRows: Number(same.total_rows), alreadyStarted: true };
  await query(INSERT_IMPORT_SQL, [orgId, importId, userId, sha256, totalRows]);
  return { importId, totalRows, alreadyStarted: false };
}

// ---- Status -------------------------------------------------------------------

export const MAX_FAILURES_SHOWN = 10;

// Only the signed-in user's own imports: company AND user in the filter.
export const STATUS_SQL = `
SELECT i.import_id, i.total_rows::int AS total_rows, i.refused_reason,
       (SELECT count(*) FROM import_rows r WHERE r.org_id = $1 AND r.import_id = i.import_id AND r.status = 'imported')::int AS done,
       (SELECT count(*) FROM import_rows r WHERE r.org_id = $1 AND r.import_id = i.import_id AND r.status = 'failed')::int AS failed
FROM imports i
WHERE i.org_id = $1 AND i.created_by = $2 AND ($3::text IS NULL OR i.import_id = $3::text)
ORDER BY i.created_at DESC
LIMIT 1`;
export const FAILURES_SQL = `
SELECT row_no::int AS row_no, reason
FROM import_rows
WHERE org_id = $1 AND import_id = $2 AND status = 'failed'
ORDER BY row_no
LIMIT $3`;

export async function importStatus(query: Query, orgId: string, userId: string, importId?: string) {
  const [found] = await query(STATUS_SQL, [orgId, userId, importId ?? null]);
  if (!found) return null; // missing, another person's or another company's: the same answer
  const total = Number(found.total_rows);
  const done = Number(found.done);
  const failed = Number(found.failed);
  const refused = typeof found.refused_reason === "string" ? found.refused_reason : undefined;
  const waiting = total - done - failed;
  const failures = failed
    ? (await query(FAILURES_SQL, [orgId, String(found.import_id), MAX_FAILURES_SHOWN])).map((r) => ({ row: Number(r.row_no), reason: String(r.reason) }))
    : [];
  return {
    import_id: String(found.import_id),
    state: refused ? ("stopped" as const) : waiting > 0 ? ("running" as const) : ("finished" as const),
    finished: Boolean(refused) || waiting <= 0,
    total_rows: total,
    rows_done: done,
    rows_failed: failed,
    rows_not_imported_yet: waiting,
    ...(refused ? { stopped_reason: refused } : {}),
    failures,
  };
}
