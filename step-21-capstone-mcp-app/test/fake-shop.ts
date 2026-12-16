// A tiny shop for the Worker tests' recording fake (test/fake-db.ts): it
// answers the inventory tools' queries with just enough rows for each tool to
// reach its real code path (the confirmation, the writes), so the tests can
// check the tool's CONTRACT: who may call it, what it asks, which statements
// it sends for which company. Whether the SQL itself is right is proved
// against a real Postgres in test/sql/tools.test.ts.
//
// It recognises each query by a piece of its text. If a tool's SQL changes so
// much that nothing here matches, the fake answers no rows and the tool says
// "not found": the tests then fail loudly instead of passing by accident.
import type { Row } from "../src/db";
import { fake } from "./fake-db";

export interface ShopOptions {
  // The status of every purchase order the fake knows (PO numbers are echoed).
  status?: string;
  // Units on the shelf for every product.
  onHand?: number;
}

const PRODUCTS: Record<string, { id: number; name: string; unit: string }> = {
  "OIL-5L": { id: 11, name: "Cooking Oil 5 L", unit: "piece" },
  "RICE-25": { id: 12, name: "Basmati Rice 25 kg", unit: "bag" },
};
const SUPPLIER = { id: 3, name: "Al-Madina Traders", whatsapp: "+923000000001", lead_time_days: 2, return_window_days: 7, return_terms: "Claim within 7 days." };
const NOW = "2026-12-13T05:00:00.000Z";

export function useFakeShop(options: ShopOptions = {}) {
  const status = options.status ?? "submitted";
  const onHand = options.onHand ?? 18;
  fake.respond = (text: string, params: unknown[]): Row[] => {
    const sql = text.replace(/\s+/g, " ");
    // purchasing.ts: one order with its supplier
    if (/FROM purchase_orders po JOIN suppliers s/.test(sql) && /po\.po_number = \$2/.test(sql)) {
      const { id: supplierId, ...supplier } = SUPPLIER;
      return [{ ...supplier, id: 7, po_number: params[1], status, note: "", created_by: "someone", created_at: NOW, submitted_by: status === "draft" ? null : "someone", submitted_at: status === "draft" ? null : NOW, supplier_id: supplierId }];
    }
    // purchasing.ts orderRun: the order's row id and its clock's run id. The
    // fake never changes an order's status, so it answers with the id that
    // submit_order would have just written, whatever the status.
    if (/^SELECT id, workflow_instance_id FROM purchase_orders/.test(sql)) {
      return [{ id: 7, workflow_instance_id: `org-${String(params[0])}-po-7` }];
    }
    // purchasing.ts: the order's lines
    if (/FROM purchase_order_lines l JOIN products p/.test(sql)) {
      return [{ product_id: 11, sku: "OIL-5L", name: "Cooking Oil 5 L", unit: "piece", qty_ordered: 10, unit_cost_paisa: "260000", line_paisa: "2600000", received: 0, damaged: 0, short: 0 }];
    }
    // stock.ts productsBySku
    if (/SELECT id, sku, name, unit, active FROM products WHERE org_id = \$1 AND sku = ANY/.test(sql)) {
      return (params[1] as string[]).filter((s) => PRODUCTS[s]).map((s) => ({ ...PRODUCTS[s], sku: s, active: true }));
    }
    if (/FROM stock_on_hand WHERE org_id = \$1 AND product_id = ANY/.test(sql)) {
      return (params[1] as number[]).map((id) => ({ product_id: id, on_hand: onHand }));
    }
    // catalog.ts: the product or supplier save_product / save_supplier would change
    if (/SELECT id FROM products WHERE org_id = \$1 AND sku = \$2 FOR UPDATE/.test(sql)) return PRODUCTS[params[1] as string] ? [{ id: PRODUCTS[params[1] as string]!.id }] : [];
    if (/SELECT id FROM suppliers WHERE org_id = \$1 AND lower\(name\) = lower\(\$2\) FOR UPDATE/.test(sql)) return [{ id: SUPPLIER.id }];
    // purchasing.ts findSupplier (exact name)
    if (/FROM suppliers WHERE org_id = \$1 AND lower\(name\) = lower\(\$2\) AND active/.test(sql)) return [SUPPLIER];
    // add_to_order: each product's offer
    if (/FROM supplier_products sp JOIN suppliers s/.test(sql) && /CASE WHEN \$3/.test(sql)) {
      return (params[1] as number[]).map((id) => ({ product_id: id, supplier_id: SUPPLIER.id, supplier: SUPPLIER.name, unit_cost_paisa: "260000" }));
    }
    // add_to_order: a new draft number and the draft itself
    if (/INSERT INTO order_counters/.test(sql)) return [{ n: 1 }];
    if (/INSERT INTO purchase_orders/.test(sql)) return [{ id: 8, po_number: "PO-0001" }];
    // catalog.ts: the price list's products
    if (/FROM products p LEFT JOIN supplier_products sp/.test(sql)) {
      return (params[1] as string[]).filter((s) => PRODUCTS[s]).map((s) => ({ id: PRODUCTS[s]!.id, sku: s, name: PRODUCTS[s]!.name, unit_cost_paisa: "260000" }));
    }
    // stock.ts STOCK_ROWS_SQL (show_stock, suggest_reorder, dashboard...)
    if (/^WITH sold AS/.test(sql.trim())) {
      return [
        { id: 11, sku: "OIL-5L", name: "Cooking Oil 5 L", category: "Oil", unit: "piece", active: true, reorder_point: 30, on_hand: onHand, sold: 56, on_order: 0, in_draft: 0, supplier: SUPPLIER.name, lead_time_days: 2, pack_size: 4, unit_cost_paisa: "260000", days_of_cover: "9.0", status: "low" },
      ];
    }
    // save_product's supplier price
    if (/INSERT INTO supplier_products/.test(sql) && /RETURNING/.test(sql)) return [{ unit_cost_paisa: "265000", pack_size: 4, preferred: true }];
    // approve_order's UPDATE
    if (/SET status = 'approved'/.test(sql)) return [{ expected_on: "2026-12-15", approved_at: NOW }];
    // Any other INSERT ... RETURNING id (counts, deliveries, products, suppliers)
    if (/^INSERT INTO (stock_counts|deliveries|products) /.test(sql.trim()) && /RETURNING id/.test(sql)) return [{ id: 1 }];
    if (/^(INSERT INTO|UPDATE) suppliers/.test(sql.trim())) return [{ name: "Al-Madina Traders", whatsapp: SUPPLIER.whatsapp, payment_days: 0, return_window_days: 7, return_terms: "", lead_time_days: 2, notes: "", active: true }];
    if (/SELECT sku, name, category, unit, reorder_point, active FROM products/.test(sql)) return [{ sku: "OIL-5L", name: "Cooking Oil 5 L", category: "Oil", unit: "piece", reorder_point: 30, active: true }];
    return [];
  };
}
