import { CsvError, parseCsv } from "./csv";
import { ToolProblem, type Query } from "./db";
import { normalizeSku } from "./inputs";
import { paisaToRs, parseRupees, rsToPaisa, toNumber } from "./money";
import { findSupplier } from "./purchasing";
import type { TenantContext } from "./tenant";

// ---------------------------------------------------------------------------
// THE CATALOG: products, suppliers, their terms and their prices. Reading it
// is for everyone; changing it is for managers and the owner (tool-policy.ts),
// because prices decide what every order costs.
// ---------------------------------------------------------------------------

type Who = Pick<TenantContext, "orgId" | "userId">;

// ---- Supplier terms (the terms that used to live in chats and memory) --------

export async function supplierTerms(query: Query, who: Who, name?: string) {
  const one = name ? await findSupplier(query, who, name) : undefined;
  const rows = await query(
    `SELECT s.name, s.whatsapp, s.payment_days, s.return_window_days, s.return_terms, s.lead_time_days, s.notes,
            (SELECT count(*) FROM supplier_products sp WHERE sp.org_id = s.org_id AND sp.supplier_id = s.id)::int AS products
     FROM suppliers s
     WHERE s.org_id = $1 AND s.active AND ($2::bigint IS NULL OR s.id = $2)
     ORDER BY s.name
     LIMIT 50`,
    [who.orgId, one?.id ?? null],
  );
  return rows.map((r) => ({
    name: String(r.name),
    whatsapp: String(r.whatsapp),
    payment_days: toNumber(r.payment_days),
    return_window_days: toNumber(r.return_window_days),
    return_terms: String(r.return_terms ?? ""),
    lead_time_days: toNumber(r.lead_time_days),
    notes: String(r.notes ?? ""),
    products: toNumber(r.products),
  }));
}

// ---- The resources (resources.ts): one sheet per supplier, and the catalog ----

// Every active supplier of the company, for the resource list. The id is the
// company's own supplier number: another company's supplier 3 is a different
// row, and row-level security never shows it here.
export async function supplierList(query: Query, who: Pick<Who, "orgId">): Promise<{ id: number; name: string }[]> {
  const rows = await query("SELECT id, name FROM suppliers WHERE org_id = $1 AND active ORDER BY name LIMIT 200", [who.orgId]);
  return rows.map((r) => ({ id: toNumber(r.id), name: String(r.name) }));
}

// One supplier's terms and what the shop buys from them. null = no such
// active supplier in THIS company (another company's id reads the same).
export async function supplierSheet(query: Query, who: Pick<Who, "orgId">, id: number) {
  const [s] = await query(
    `SELECT name, whatsapp, payment_days, return_window_days, return_terms, lead_time_days, notes
     FROM suppliers WHERE org_id = $1 AND id = $2 AND active`,
    [who.orgId, id],
  );
  if (!s) return null;
  const products = await query(
    `SELECT p.sku, p.name, p.unit, sp.unit_cost_paisa::text AS cost, sp.pack_size, sp.preferred
     FROM supplier_products sp JOIN products p ON p.org_id = sp.org_id AND p.id = sp.product_id
     WHERE sp.org_id = $1 AND sp.supplier_id = $2 AND p.active
     ORDER BY p.name LIMIT 300`,
    [who.orgId, id],
  );
  return {
    name: String(s.name),
    whatsapp: String(s.whatsapp),
    payment_days: toNumber(s.payment_days),
    lead_time_days: toNumber(s.lead_time_days),
    return_window_days: toNumber(s.return_window_days),
    return_terms: String(s.return_terms ?? ""),
    notes: String(s.notes ?? ""),
    products: products.map((r) => ({ sku: String(r.sku), name: String(r.name), unit: String(r.unit), unit_cost_rs: paisaToRs(r.cost), pack_size: toNumber(r.pack_size), preferred: Boolean(r.preferred) })),
  };
}

// The whole catalog as one sheet (about 300 products for Noor Traders), with
// each product's preferred supplier. No stock figures: those change all day
// and come from show_stock.
export async function catalogSheet(query: Query, who: Pick<Who, "orgId">) {
  const rows = await query(
    `SELECT p.sku, p.name, p.category, p.unit, p.reorder_point, s.name AS supplier
     FROM products p
     LEFT JOIN supplier_products sp ON sp.org_id = p.org_id AND sp.product_id = p.id AND sp.preferred
     LEFT JOIN suppliers s ON s.org_id = sp.org_id AND s.id = sp.supplier_id
     WHERE p.org_id = $1 AND p.active
     ORDER BY p.category, p.name
     LIMIT 1000`,
    [who.orgId],
  );
  return rows.map((r) => ({
    sku: String(r.sku),
    name: String(r.name),
    category: String(r.category),
    unit: String(r.unit),
    reorder_point: toNumber(r.reorder_point),
    ...(r.supplier ? { supplier: String(r.supplier) } : {}),
  }));
}

// ---- Saving a product --------------------------------------------------------

export interface ProductChange {
  sku: string;
  name?: string;
  category?: string;
  unit?: "bag" | "kg" | "carton" | "piece";
  reorder_point?: number;
  active?: boolean;
  // Optional: link it to a supplier at a price (needed before it can be ordered).
  supplier?: string;
  unit_cost_rs?: number;
  pack_size?: number;
  preferred?: boolean;
}

// Adds a product (sku not seen before: name, category and unit are needed) or
// changes the given fields of an existing one. A new product starts with 0 in
// stock: count the shelf with record_stock_count to put stock in.
export async function saveProduct(query: Query, who: Who, change: ProductChange) {
  const skuText = normalizeSku(change.sku);
  const [existing] = await query("SELECT id FROM products WHERE org_id = $1 AND sku = $2 FOR UPDATE", [who.orgId, skuText]);
  let productId: number;
  if (existing) {
    productId = toNumber(existing.id);
    await query(
      `UPDATE products SET name = coalesce($3, name), category = coalesce($4, category), unit = coalesce($5, unit),
              reorder_point = coalesce($6::int, reorder_point), active = coalesce($7::boolean, active)
       WHERE org_id = $1 AND id = $2`,
      [who.orgId, productId, change.name ?? null, change.category ?? null, change.unit ?? null, change.reorder_point ?? null, change.active ?? null],
    );
  } else {
    const missing = (["name", "category", "unit"] as const).filter((k) => change[k] === undefined);
    if (missing.length) throw new ToolProblem(`${skuText} is a new product, so give its ${missing.join(", ")} too. (To change an existing one, check the sku with find_products.)`);
    const [made] = await query(
      "INSERT INTO products (org_id, sku, name, category, unit, reorder_point, active) VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id",
      [who.orgId, skuText, change.name, change.category, change.unit, change.reorder_point ?? 0, change.active ?? true],
    );
    productId = toNumber(made!.id);
  }

  let link: { supplier: string; unit_cost_rs: number; pack_size: number; preferred: boolean } | undefined;
  if (change.supplier) {
    const supplier = await findSupplier(query, who, change.supplier);
    // At most one preferred supplier per product (a unique index): switch the
    // old one off first, in the same transaction.
    if (change.preferred) {
      await query("UPDATE supplier_products SET preferred = false WHERE org_id = $1 AND product_id = $2 AND supplier_id <> $3 AND preferred", [who.orgId, productId, supplier.id]);
    }
    const [current] = await query("SELECT unit_cost_paisa FROM supplier_products WHERE org_id = $1 AND supplier_id = $2 AND product_id = $3", [who.orgId, supplier.id, productId]);
    if (!current && change.unit_cost_rs === undefined) throw new ToolProblem(`${supplier.name} has no price for ${skuText} yet: give unit_cost_rs too.`);
    const [r] = await query(
      `INSERT INTO supplier_products (org_id, supplier_id, product_id, unit_cost_paisa, pack_size, preferred)
       VALUES ($1, $2, $3, $4, coalesce($5::int, 1), coalesce($6::boolean, false))
       ON CONFLICT (org_id, supplier_id, product_id) DO UPDATE SET
         unit_cost_paisa = coalesce($7::bigint, supplier_products.unit_cost_paisa),
         pack_size = coalesce($5::int, supplier_products.pack_size),
         preferred = coalesce($6::boolean, supplier_products.preferred),
         updated_at = now()
       RETURNING unit_cost_paisa::text AS unit_cost_paisa, pack_size, preferred`,
      [
        who.orgId,
        supplier.id,
        productId,
        change.unit_cost_rs !== undefined ? rsToPaisa(change.unit_cost_rs) : toNumber(current?.unit_cost_paisa),
        change.pack_size ?? null,
        change.preferred ?? null,
        change.unit_cost_rs !== undefined ? rsToPaisa(change.unit_cost_rs) : null,
      ],
    );
    link = { supplier: supplier.name, unit_cost_rs: paisaToRs(r!.unit_cost_paisa), pack_size: toNumber(r!.pack_size), preferred: Boolean(r!.preferred) };
  }

  const [p] = await query("SELECT sku, name, category, unit, reorder_point, active FROM products WHERE org_id = $1 AND id = $2", [who.orgId, productId]);
  return {
    created: !existing,
    product: { sku: String(p!.sku), name: String(p!.name), category: String(p!.category), unit: String(p!.unit), reorder_point: toNumber(p!.reorder_point), active: Boolean(p!.active) },
    ...(link ? { supplier_price: link } : {}),
  };
}

// ---- Saving a supplier -------------------------------------------------------

export interface SupplierChange {
  name: string;
  whatsapp?: string;
  payment_days?: number;
  return_window_days?: number;
  return_terms?: string;
  lead_time_days?: number;
  notes?: string;
  active?: boolean;
}

// Adds a supplier (a name not seen before: the WhatsApp number is needed) or
// changes the given fields. Matched by the EXACT name (any case), never a part
// of it: "Al-Madina" must not quietly change "Al-Madina Traders".
export async function saveSupplier(query: Query, who: Who, change: SupplierChange) {
  const name = change.name.trim();
  const [existing] = await query("SELECT id FROM suppliers WHERE org_id = $1 AND lower(name) = lower($2) FOR UPDATE", [who.orgId, name]);
  const values = [change.whatsapp ?? null, change.payment_days ?? null, change.return_window_days ?? null, change.return_terms ?? null, change.lead_time_days ?? null, change.notes ?? null, change.active ?? null];
  let row;
  if (existing) {
    [row] = await query(
      `UPDATE suppliers SET whatsapp = coalesce($3, whatsapp), payment_days = coalesce($4::int, payment_days),
              return_window_days = coalesce($5::int, return_window_days), return_terms = coalesce($6, return_terms),
              lead_time_days = coalesce($7::int, lead_time_days), notes = coalesce($8, notes), active = coalesce($9::boolean, active)
       WHERE org_id = $1 AND id = $2
       RETURNING name, whatsapp, payment_days, return_window_days, return_terms, lead_time_days, notes, active`,
      [who.orgId, toNumber(existing.id), ...values],
    );
  } else {
    if (!change.whatsapp) throw new ToolProblem(`"${name}" is a new supplier, so give their WhatsApp number too (like +923001234567). To change an existing one, check the exact name with get_supplier_terms.`);
    [row] = await query(
      `INSERT INTO suppliers (org_id, name, whatsapp, payment_days, return_window_days, return_terms, lead_time_days, notes, active)
       VALUES ($1, $2, $3, coalesce($4::int, 0), coalesce($5::int, 0), coalesce($6, ''), coalesce($7::int, 1), coalesce($8, ''), coalesce($9::boolean, true))
       RETURNING name, whatsapp, payment_days, return_window_days, return_terms, lead_time_days, notes, active`,
      [who.orgId, name, ...values],
    );
  }
  return {
    created: !existing,
    supplier: {
      name: String(row!.name),
      whatsapp: String(row!.whatsapp),
      payment_days: toNumber(row!.payment_days),
      return_window_days: toNumber(row!.return_window_days),
      return_terms: String(row!.return_terms),
      lead_time_days: toNumber(row!.lead_time_days),
      notes: String(row!.notes),
      active: Boolean(row!.active),
    },
  };
}

// ---- Price lists (CSV from the supplier's Excel) ------------------------------

export const MAX_CSV_CHARS = 200_000;
export const MAX_CSV_ROWS = 2_000;

const HEADERS = {
  sku: ["sku", "code", "item code", "product code"],
  cost: ["unit_cost", "unit cost", "cost", "price", "unit price", "rate"],
  pack: ["pack_size", "pack size", "pack"],
  supplierSku: ["supplier_sku", "supplier sku", "their code"],
} as const;

// A cell starting with = + - @ (or a tab or carriage return) is run as a
// FORMULA when the file is opened in Excel later ("CSV injection"). A price
// list has no reason to hold one, so such a row is refused, not cleaned.
export const looksLikeFormula = (cell: string) => /^[=+\-@\t\r]/.test(cell);

export interface PriceRow {
  row: number;
  sku: string;
  productId: number;
  name: string;
  newCostPaisa: number;
  oldCostPaisa?: number;
  packSize?: number;
  supplierSku?: string;
}

export interface PriceListCheck {
  supplierId: number;
  supplier: string;
  sha256: string;
  ok: PriceRow[];
  rejected: { row: number; reason: string }[];
}

async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// Reads and checks every row; writes nothing. Rows that fail are listed with
// their row number and why; the good rows are what `apply` would write.
export async function checkPriceList(query: Query, who: Who, supplierName: string, csv: string): Promise<PriceListCheck> {
  const supplier = await findSupplier(query, who, supplierName);
  let rows: string[][];
  try {
    rows = parseCsv(csv);
  } catch (error) {
    if (error instanceof CsvError) throw new ToolProblem(`The CSV can't be read: ${error.message} Nothing was changed.`);
    throw error;
  }
  if (rows.length < 2) throw new ToolProblem("The CSV needs a header row (sku, unit_cost) and at least one price row.");
  if (rows.length - 1 > MAX_CSV_ROWS) throw new ToolProblem(`The CSV has ${rows.length - 1} rows; at most ${MAX_CSV_ROWS} at a time. Split it into smaller files.`);

  const header = rows[0]!.map((h) => h.toLowerCase().trim());
  const col = (names: readonly string[]) => header.findIndex((h) => names.includes(h));
  const at = { sku: col(HEADERS.sku), cost: col(HEADERS.cost), pack: col(HEADERS.pack), supplierSku: col(HEADERS.supplierSku) };
  if (at.sku < 0 || at.cost < 0) throw new ToolProblem(`The header row must name a sku column and a price column (for example: sku,unit_cost). It has: ${header.join(", ").slice(0, 200)}`);

  const skus = rows.slice(1).map((r) => normalizeSku(r[at.sku] ?? ""));
  const known = await query(
    `SELECT p.id, p.sku, p.name, sp.unit_cost_paisa::text AS unit_cost_paisa
     FROM products p
     LEFT JOIN supplier_products sp ON sp.org_id = p.org_id AND sp.product_id = p.id AND sp.supplier_id = $3
     WHERE p.org_id = $1 AND p.sku = ANY($2::text[])`,
    [who.orgId, skus, supplier.id],
  );
  const bySku = new Map(known.map((k) => [String(k.sku), k]));

  const ok: PriceRow[] = [];
  const rejected: { row: number; reason: string }[] = [];
  const seen = new Set<string>();
  rows.slice(1).forEach((cells, i) => {
    const row = i + 2; // as the person sees it in Excel: the header is row 1
    const reject = (reason: string) => rejected.push({ row, reason });
    // "1,250" without quotes splits into two cells ("1" and "250"): reading
    // the first one would save Rs 1. A row wider than its header is refused.
    if (cells.length > header.length) return reject("more cells than the header: a price with a comma must be in quotes (\"1,250\") or written 1250");
    if (cells.some(looksLikeFormula)) return reject("a cell starts with = + - or @ (a spreadsheet formula); type plain values");
    const skuText = normalizeSku(cells[at.sku] ?? "");
    const product = bySku.get(skuText);
    if (!skuText) return reject("no sku");
    if (!product) return reject(`unknown sku ${skuText.slice(0, 32)}`);
    if (seen.has(skuText)) return reject(`${skuText} appears again (only its first row is used)`);
    const cost = parseRupees(cells[at.cost] ?? "");
    if (cost === undefined) return reject(`price "${(cells[at.cost] ?? "").slice(0, 20)}" is not an amount in rupees`);
    // A price that falls below half or more than doubles is almost always a
    // typing or splitting mistake ("Rs 2,550" unquoted reads as Rs 2 with a
    // pack of 550). Refused here; a real big change can be made for one
    // product with save_product, where a person names the exact price.
    const old = product.unit_cost_paisa === null || product.unit_cost_paisa === undefined ? undefined : toNumber(product.unit_cost_paisa);
    if (old !== undefined && (cost < old / 2 || cost > old * 2)) {
      return reject(`price ${paisaToRs(cost)} is far from the current ${paisaToRs(old)} (below half or above double): check the row, or change it with save_product`);
    }
    let packSize: number | undefined;
    if (at.pack >= 0 && (cells[at.pack] ?? "") !== "") {
      packSize = Number(cells[at.pack]);
      if (!Number.isInteger(packSize) || packSize < 1 || packSize > 10_000) return reject("pack size must be a whole number from 1 to 10000");
    }
    const supplierSku = at.supplierSku >= 0 ? (cells[at.supplierSku] ?? "").slice(0, 40) || undefined : undefined;
    seen.add(skuText);
    ok.push({
      row,
      sku: skuText,
      productId: toNumber(product.id),
      name: String(product.name),
      newCostPaisa: cost,
      ...(product.unit_cost_paisa !== null && product.unit_cost_paisa !== undefined ? { oldCostPaisa: toNumber(product.unit_cost_paisa) } : {}),
      ...(packSize !== undefined ? { packSize } : {}),
      ...(supplierSku ? { supplierSku } : {}),
    });
  });
  return { supplierId: supplier.id, supplier: supplier.name, sha256: await sha256(csv), ok, rejected };
}

// Writes the good rows in ONE transaction (the caller's), and a record of the
// import. A product this supplier did not sell before gets a new price line
// (not preferred: choosing the preferred supplier is a person's decision).
export async function applyPriceList(query: Query, who: Who, check: PriceListCheck): Promise<number> {
  if (check.ok.length) {
    const ids = check.ok.map((r) => r.productId);
    const costs = check.ok.map((r) => r.newCostPaisa);
    const packs = check.ok.map((r) => r.packSize ?? null);
    const codes = check.ok.map((r) => r.supplierSku ?? null);
    await query(
      `UPDATE supplier_products sp
       SET unit_cost_paisa = x.cost, pack_size = coalesce(x.pack, sp.pack_size), supplier_sku = coalesce(x.code, sp.supplier_sku), updated_at = now()
       FROM unnest($3::bigint[], $4::bigint[], $5::int[], $6::text[]) AS x(product_id, cost, pack, code)
       WHERE sp.org_id = $1 AND sp.supplier_id = $2 AND sp.product_id = x.product_id`,
      [who.orgId, check.supplierId, ids, costs, packs, codes],
    );
    await query(
      `INSERT INTO supplier_products (org_id, supplier_id, product_id, unit_cost_paisa, pack_size, supplier_sku)
       SELECT $1, $2, x.product_id, x.cost, coalesce(x.pack, 1), x.code
       FROM unnest($3::bigint[], $4::bigint[], $5::int[], $6::text[]) AS x(product_id, cost, pack, code)
       ON CONFLICT (org_id, supplier_id, product_id) DO NOTHING`,
      [who.orgId, check.supplierId, ids, costs, packs, codes],
    );
  }
  await query(
    "INSERT INTO price_list_imports (org_id, supplier_id, imported_by, csv_sha256, rows_applied, rows_rejected) VALUES ($1, $2, $3, $4, $5, $6)",
    [who.orgId, check.supplierId, who.userId, check.sha256, check.ok.length, check.rejected.length],
  );
  return check.ok.length;
}
