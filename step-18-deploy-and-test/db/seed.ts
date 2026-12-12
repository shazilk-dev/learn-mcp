// The SQL that copies the demo company's rows into another company. Used by
// scripts/seed-mine.ts and by the SQL tests (to build a second company).
//
// Every statement only reads org_id = 'demo' and only writes org_id = $1, and
// keeps the same ids, so the copy's foreign keys point inside the new company.
export type Exec = (text: string, params: unknown[]) => Promise<number>;

const STEPS: Array<[table: string, sql: string]> = [
  [
    "staging.flat_sales",
    // The spreadsheet has no natural key, so copy it only once per company.
    `INSERT INTO staging.flat_sales (org_id, order_ref, order_date, customer_name, customer_email, customer_city, product_names, categories, unit_prices, quantities)
     SELECT $1, order_ref, order_date, customer_name, customer_email, customer_city, product_names, categories, unit_prices, quantities
     FROM staging.flat_sales
     WHERE org_id = 'demo' AND NOT EXISTS (SELECT 1 FROM staging.flat_sales WHERE org_id = $1)
     ORDER BY row_no`,
  ],
  [
    "categories",
    `INSERT INTO categories (org_id, category_id, name)
     SELECT $1, category_id, name FROM categories WHERE org_id = 'demo'
     ON CONFLICT DO NOTHING`,
  ],
  [
    "products",
    // sku and description come along; the embedding does NOT (npm run embed
    // makes it for the new company, with the model that is in use).
    `INSERT INTO products (org_id, product_id, category_id, name, list_price, sku, description)
     SELECT $1, product_id, category_id, name, list_price, sku, description FROM products WHERE org_id = 'demo'
     ON CONFLICT DO NOTHING`,
  ],
  [
    "customers",
    `INSERT INTO customers (org_id, customer_id, name, email, city)
     SELECT $1, customer_id, name, email, city FROM customers WHERE org_id = 'demo'
     ON CONFLICT DO NOTHING`,
  ],
  [
    "orders",
    `INSERT INTO orders (org_id, order_id, customer_id, order_date)
     SELECT $1, order_id, customer_id, order_date FROM orders WHERE org_id = 'demo'
     ON CONFLICT DO NOTHING`,
  ],
  [
    "order_items",
    `INSERT INTO order_items (org_id, order_id, line_no, product_id, quantity, unit_price)
     SELECT $1, order_id, line_no, product_id, quantity, unit_price FROM order_items WHERE org_id = 'demo'
     ON CONFLICT DO NOTHING`,
  ],
];

// Runs the steps in order (parents before children, so foreign keys hold) and
// returns how many new rows each table got. The caller owns the transaction.
export async function copyDemoData(exec: Exec, orgId: string): Promise<Record<string, number>> {
  const counts: Record<string, number> = {};
  for (const [table, sql] of STEPS) counts[table] = await exec(sql, [orgId]);
  return counts;
}
