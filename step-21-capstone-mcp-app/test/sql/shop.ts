// A small shop for the tool tests, built by the OWNER (who skips row-level
// security), and a way to run the REAL store functions from src/ as the
// Worker's role (app_connector) inside the test's own transaction.
//
// How: the test opens a transaction, builds the shop, then switches to
// app_connector with SET LOCAL ROLE. `shopDb` is the real forTenant from
// src/db.ts on that connection, with BEGIN/COMMIT/ROLLBACK turned into a
// savepoint, so each tool call is one "transaction" exactly like in production
// (and a failed call rolls back to before it), and the whole test is undone by
// the ROLLBACK at the end.
import type pg from "pg";
import { tenantDb, type Db, type Row } from "../../src/db";
import type { TenantContext } from "../../src/tenant";

export function savepointDb(client: pg.Client): Db {
  return tenantDb(async () => ({
    conn: {
      query: async (text: string, params?: unknown[]) => {
        const mapped = text === "BEGIN" ? "SAVEPOINT tool" : text === "COMMIT" ? "RELEASE SAVEPOINT tool" : text === "ROLLBACK" ? "ROLLBACK TO SAVEPOINT tool" : text;
        return { rows: (await client.query(mapped, params)).rows as Row[] };
      },
    },
    release: async () => undefined,
  }));
}

export const NOOR = "tools-test-noor";
export const KARACHI = "tools-test-karachi";

export const person = (orgId: string, role: TenantContext["role"], userId = `${role}-of-${orgId}`): TenantContext => ({ orgId, userId, role, tier: "shared", requestId: "req-test" });

type Sql = (text: string, params?: unknown[]) => Promise<Row[]>;

export interface Shop {
  suppliers: { madina: number; oil: number; tea: number };
  products: Record<"RICE-25" | "OIL-5L" | "TEA-950" | "SUGAR-KG" | "NEW-ITEM", number>;
}

// Noor (test): approval limit Rs 150,000, safety days 3. Four weeks of sales,
// backdated, so each product has a known status:
//   RICE-25   40 in, 32 sold (about 1.1 a day): 8 left, at or below its reorder point 10  -> low
//   OIL-5L    74 in, 56 sold (2 a day): 18 left, below reorder point 30                  -> low
//   TEA-950   400 in, 7 sold: 393 left, about 1,572 days                                 -> slow
//   SUGAR-KG  200 in, 84 sold (3 a day): 116 left, about 39 days                          -> ok
//   NEW-ITEM  nothing in, no supplier                                                      -> out
export async function buildNoor(sql: Sql): Promise<Shop> {
  const id = async (text: string, params: unknown[]) => Number((await sql(text, params))[0]!.id);
  await sql("INSERT INTO company_settings (org_id, approval_limit_paisa, time_zone, low_stock_safety_days) VALUES ($1, 15000000, 'Asia/Karachi', 3)", [NOOR]);
  const supplier = (name: string, lead: number, window: number, terms: string) =>
    id("INSERT INTO suppliers (org_id, name, whatsapp, lead_time_days, return_window_days, return_terms, payment_days) VALUES ($1, $2, '+923000000001', $3, $4, $5, 15) RETURNING id", [NOOR, name, lead, window, terms]);
  const suppliers = {
    madina: await supplier("Al-Madina Traders", 2, 7, "Short or damaged goods: claim within 7 days with photos."),
    oil: await supplier("Karachi Oil Co", 3, 3, "Leaking tins replaced."),
    tea: await supplier("Tea House", 5, 0, ""),
  };
  const product = (sku: string, name: string, category: string, unit: string, reorder: number) =>
    id("INSERT INTO products (org_id, sku, name, category, unit, reorder_point) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id", [NOOR, sku, name, category, unit, reorder]);
  const products = {
    "RICE-25": await product("RICE-25", "Basmati Rice 25 kg", "Rice", "bag", 10),
    "OIL-5L": await product("OIL-5L", "Cooking Oil 5 L", "Oil", "piece", 30),
    "TEA-950": await product("TEA-950", "Royal Leaf Tea 950 g", "Tea", "piece", 5),
    "SUGAR-KG": await product("SUGAR-KG", "Sugar (loose)", "Sugar", "kg", 50),
    "NEW-ITEM": await product("NEW-ITEM", "New Item & Co \"special\"", "Misc", "piece", 0),
  };
  const price = (s: number, p: number, paisa: number, preferred: boolean, pack = 1) =>
    sql("INSERT INTO supplier_products (org_id, supplier_id, product_id, unit_cost_paisa, preferred, pack_size) VALUES ($1, $2, $3, $4, $5, $6)", [NOOR, s, p, paisa, preferred, pack]);
  await price(suppliers.madina, products["RICE-25"], 950000, true);
  await price(suppliers.oil, products["OIL-5L"], 260000, true, 4);
  await price(suppliers.madina, products["OIL-5L"], 270000, false);
  await price(suppliers.tea, products["TEA-950"], 120000, true);
  await price(suppliers.madina, products["SUGAR-KG"], 15000, true);

  const move = (p: number, qty: number, kind: string, daysAgo: number) =>
    sql("INSERT INTO stock_movements (org_id, product_id, qty_change, kind, created_by, created_at) VALUES ($1, $2, $3, $4, 'seed', now() - make_interval(days => $5))", [NOOR, p, qty, kind, daysAgo]);
  await move(products["RICE-25"], 40, "opening", 30);
  await move(products["OIL-5L"], 74, "opening", 30);
  await move(products["TEA-950"], 400, "opening", 30);
  await move(products["SUGAR-KG"], 200, "opening", 30);
  // Sales spread over the last 27 days (inside the 28-day window).
  for (let day = 1; day <= 27; day++) {
    await move(products["OIL-5L"], day <= 1 ? -4 : -2, "sale", day); // 4 + 26 x 2 = 56
    await move(products["SUGAR-KG"], day <= 3 ? -4 : -3, "sale", day); // 3 x 4 + 24 x 3 = 84
    if (day <= 16) await move(products["RICE-25"], -2, "sale", day); // 32
    if (day <= 7) await move(products["TEA-950"], -1, "sale", day); // 7
  }
  return { suppliers, products };
}

// Karachi (test): smaller, its OWN RICE-25 and its own PO-0001, so the
// cross-tenant tests can use names and numbers that exist in both companies.
export async function buildKarachi(sql: Sql): Promise<void> {
  const id = async (text: string, params: unknown[]) => Number((await sql(text, params))[0]!.id);
  const supplier = await id("INSERT INTO suppliers (org_id, name, whatsapp) VALUES ($1, 'Karachi Wholesale', '+923000000002') RETURNING id", [KARACHI]);
  const product = await id("INSERT INTO products (org_id, sku, name, category, unit) VALUES ($1, 'RICE-25', 'Karachi Rice 25 kg', 'Rice', 'bag') RETURNING id", [KARACHI]);
  await sql("INSERT INTO supplier_products (org_id, supplier_id, product_id, unit_cost_paisa, preferred) VALUES ($1, $2, $3, 900000, true)", [KARACHI, supplier, product]);
  await sql("INSERT INTO stock_movements (org_id, product_id, qty_change, kind, created_by) VALUES ($1, $2, 5, 'opening', 'seed')", [KARACHI, product]);
  await sql("INSERT INTO order_counters (org_id, next_no) VALUES ($1, 2)", [KARACHI]);
  const po = await id("INSERT INTO purchase_orders (org_id, po_number, supplier_id, created_by) VALUES ($1, 'PO-0001', $2, 'k') RETURNING id", [KARACHI, supplier]);
  await sql("INSERT INTO purchase_order_lines (org_id, po_id, product_id, qty_ordered, unit_cost_paisa) VALUES ($1, $2, $3, 3, 900000)", [KARACHI, po, product]);
}
