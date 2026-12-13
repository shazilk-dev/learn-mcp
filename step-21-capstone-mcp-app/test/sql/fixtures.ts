// A small company with one row in EVERY business table, built by the owner.
// The isolation tests build two of these, A and B, with B's names carrying a
// SECRET word, so any leak of a B row into something A sees is easy to spot.
import type { Row } from "./db";

export interface CompanyIds {
  org: string;
  productId: number;
  supplierId: number;
  draftPoId: number;
  submittedPoId: number;
  deliveryId: number;
  countId: number;
}

type Sql = (text: string, params?: unknown[]) => Promise<Row[]>;

export async function buildCompany(sql: Sql, org: string, word: string): Promise<CompanyIds> {
  const first = async (text: string, params: unknown[]) => Number((await sql(text, params))[0]!.id);
  await sql("INSERT INTO company_settings (org_id, approval_limit_paisa) VALUES ($1, 10000000)", [org]);
  const productId = await first("INSERT INTO products (org_id, sku, name, category, unit) VALUES ($1, 'RICE-25', $2, 'Rice', 'bag') RETURNING id", [org, `${word} Rice 25 kg`]);
  const supplierId = await first(
    "INSERT INTO suppliers (org_id, name, whatsapp, return_terms, notes) VALUES ($1, $2, '+923000000099', $3, $4) RETURNING id",
    [org, `${word} Traders`, `${word} return terms`, `${word} notes`],
  );
  await sql("INSERT INTO supplier_products (org_id, supplier_id, product_id, unit_cost_paisa, preferred) VALUES ($1, $2, $3, 950000, true)", [org, supplierId, productId]);
  await sql("INSERT INTO stock_movements (org_id, product_id, qty_change, kind, reference, created_by) VALUES ($1, $2, 50, 'opening', $3, 'u')", [org, productId, `${word}-ref`]);
  const countId = await first("INSERT INTO stock_counts (org_id, counted_by, note) VALUES ($1, 'u', $2) RETURNING id", [org, `${word} count`]);
  await sql("INSERT INTO stock_count_lines (org_id, count_id, product_id, expected, counted) VALUES ($1, $2, $3, 50, 50)", [org, countId, productId]);
  await sql("INSERT INTO order_counters (org_id, next_no) VALUES ($1, 3)", [org]);
  // Both companies have a PO-0001 and a PO-0002: numbers are per company.
  const submittedPoId = await first("INSERT INTO purchase_orders (org_id, po_number, supplier_id, note, created_by) VALUES ($1, 'PO-0001', $2, $3, 'u') RETURNING id", [org, supplierId, `${word} order note`]);
  await sql("INSERT INTO purchase_order_lines (org_id, po_id, product_id, qty_ordered, unit_cost_paisa) VALUES ($1, $2, $3, 10, 950000)", [org, submittedPoId, productId]);
  await sql("UPDATE purchase_orders SET status = 'submitted', submitted_by = 'u', submitted_at = now() WHERE org_id = $1 AND id = $2", [org, submittedPoId]);
  const draftPoId = await first("INSERT INTO purchase_orders (org_id, po_number, supplier_id, created_by) VALUES ($1, 'PO-0002', $2, 'u') RETURNING id", [org, supplierId]);
  await sql("INSERT INTO purchase_order_lines (org_id, po_id, product_id, qty_ordered, unit_cost_paisa) VALUES ($1, $2, $3, 5, 950000)", [org, draftPoId, productId]);
  const deliveryId = await first("INSERT INTO deliveries (org_id, po_id, received_by, note) VALUES ($1, $2, 'u', $3) RETURNING id", [org, submittedPoId, `${word} delivery`]);
  await sql("INSERT INTO delivery_lines (org_id, delivery_id, product_id, qty_received, qty_short) VALUES ($1, $2, $3, 8, 2)", [org, deliveryId, productId]);
  await sql("INSERT INTO reminders (org_id, po_id, kind, due_at, note) VALUES ($1, $2, 'approval_pending', now(), $3)", [org, submittedPoId, `${word} reminder`]);
  await sql("INSERT INTO price_list_imports (org_id, supplier_id, imported_by, csv_sha256, rows_applied, rows_rejected) VALUES ($1, $2, 'u', $3, 1, 0)", [org, supplierId, "a".repeat(64)]);
  await sql("INSERT INTO audit_log (org_id, actor_kind, actor, action, outcome, request_id, ms) VALUES ($1, 'user', $2, 'show_stock', 'ok', 'req-1', 3)", [org, `${word.toLowerCase()}-user`]);
  return { org, productId, supplierId, draftPoId, submittedPoId, deliveryId, countId };
}

// Every table (and the view) that holds company rows. roles.test.ts checks
// that this list matches the database, so a new table can't be forgotten here.
export const COMPANY_TABLES = [
  "company_settings",
  "products",
  "suppliers",
  "supplier_products",
  "stock_movements",
  "stock_counts",
  "stock_count_lines",
  "order_counters",
  "purchase_orders",
  "purchase_order_lines",
  "deliveries",
  "delivery_lines",
  "reminders",
  "price_list_imports",
  "audit_log",
] as const;
export const COMPANY_VIEWS = ["stock_on_hand"] as const;
