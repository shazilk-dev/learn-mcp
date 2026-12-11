// SQL tests against a REAL Postgres (see vitest.sql.config.ts).
//   npm run db:migrate   (once, on your test database)
//   npm run test:sql
// Each test runs inside BEGIN ... ROLLBACK, so nothing is left behind.
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Query } from "../../src/db";
import { copyDemoData } from "../../db/seed";
import {
  COMPARISON_NAMES,
  QUESTION_NAMES,
  answerQuestion,
  compareDesigns,
  describeSchema,
  hasSalesData,
  resolvePeriod,
} from "../../src/sales";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("Set DATABASE_URL (the OWNER string of your test database; see .dev.vars.example) in .dev.vars, then run npm run db:migrate and npm run test:sql.");

const client = new pg.Client({ connectionString: url });
const query: Query = async (text, params) => (await client.query(text, params)).rows;
const one = async (text: string, params: unknown[] = []) => (await query(text, params))[0] ?? {};
const ALL_TIME = resolvePeriod("all_time", undefined);

// Runs SQL that MUST fail, without breaking the surrounding transaction.
async function expectRefused(text: string, params: unknown[], reason: RegExp) {
  await client.query("SAVEPOINT attempt");
  await expect(client.query(text, params)).rejects.toThrow(reason);
  await client.query("ROLLBACK TO SAVEPOINT attempt");
}

beforeAll(async () => {
  await client.connect();
  const ran = await one("SELECT to_regclass('public.schema_migrations') IS NOT NULL AS ok");
  if (!ran.ok) throw new Error("No migrations found. Run npm run db:migrate first.");
});
afterAll(() => client.end());
beforeEach(() => client.query("BEGIN"));
afterEach(() => client.query("ROLLBACK"));

describe("the normal forms, migration by migration", () => {
  it("1NF: the flat sheet has multi-value cells; the 1NF table has one value per cell and loses no line", async () => {
    expect((await one("SELECT count(*)::int AS n FROM staging.flat_sales WHERE org_id = 'demo' AND product_names LIKE '%,%'")).n).toBe(9);
    expect((await one("SELECT count(*)::int AS n FROM staging.sales_1nf WHERE product_name LIKE '%,%'")).n).toBe(0);
    // 442 sheet rows, 9 of them holding two products -> 451 lines.
    expect((await one("SELECT count(*)::int AS n FROM staging.sales_1nf WHERE org_id = 'demo'")).n).toBe(451);
  });

  it("2NF: one row per order, with its lines split off", async () => {
    expect((await one("SELECT count(*)::int AS n FROM staging.orders_2nf WHERE org_id = 'demo'")).n).toBe(209);
    expect((await one("SELECT count(*)::int AS n FROM staging.order_lines_2nf WHERE org_id = 'demo'")).n).toBe(451);
  });

  it("3NF: each fact stored once, and no sales are lost on the way", async () => {
    const counts = await one(`SELECT
      (SELECT count(*) FROM customers   WHERE org_id = 'demo')::int AS customers,
      (SELECT count(*) FROM categories  WHERE org_id = 'demo')::int AS categories,
      (SELECT count(*) FROM products    WHERE org_id = 'demo')::int AS products,
      (SELECT count(*) FROM orders      WHERE org_id = 'demo')::int AS orders,
      (SELECT count(*) FROM order_items WHERE org_id = 'demo')::int AS items`);
    expect(counts).toEqual({ customers: 21, categories: 7, products: 20, orders: 209, items: 451 });
    const totals = await one(`SELECT
      (SELECT sum(quantity * unit_price) FROM staging.sales_1nf WHERE org_id = 'demo')::float8 AS flat,
      (SELECT sum(quantity * unit_price) FROM order_items       WHERE org_id = 'demo')::float8 AS normalized`);
    expect(totals.normalized).toBe(totals.flat);
  });

  it("puts the company in EVERY primary key and foreign key", async () => {
    const rows = await query(
      `SELECT cl.relname AS t, con.contype AS kind, pg_get_constraintdef(con.oid) AS def
       FROM pg_constraint con JOIN pg_class cl ON cl.oid = con.conrelid
       WHERE cl.relnamespace = 'public'::regnamespace AND con.contype IN ('p', 'f')
         AND cl.relname IN ('customers', 'categories', 'products', 'orders', 'order_items')`,
      [],
    );
    expect(rows.length).toBe(5 + 4); // 5 primary keys, 4 foreign keys
    for (const r of rows) expect(String(r.def), `${r.t}: ${r.def}`).toMatch(/\(org_id, /);
  });
});

describe("the rules the database enforces", () => {
  it("refuses a zero quantity, a negative price, a bad email and a duplicate customer", async () => {
    await expectRefused("UPDATE order_items SET quantity = 0 WHERE org_id = 'demo' AND line_no = 1", [], /check constraint/);
    await expectRefused("UPDATE products SET list_price = -1 WHERE org_id = 'demo'", [], /check constraint/);
    await expectRefused("INSERT INTO customers (org_id, name, email, city) VALUES ('demo', 'X', 'Not-Lower@Example.com', 'Lahore')", [], /check constraint/);
    await expectRefused("INSERT INTO customers (org_id, name, email, city) VALUES ('demo', 'Copy', 'orders@almadina.example', 'Karachi')", [], /unique/);
  });

  it("allows the same email in a DIFFERENT company", async () => {
    await client.query("INSERT INTO customers (org_id, name, email, city) VALUES ('other-co', 'Same email', 'orders@almadina.example', 'Karachi')");
  });

  it("refuses an order line that points at another company's product", async () => {
    await copyDemoData(async (t, p) => (await client.query(t, p)).rowCount ?? 0, "org_a");
    const demoProduct = await one("SELECT product_id FROM products WHERE org_id = 'demo' LIMIT 1");
    // org_b has an order, and tries to use a product id that only exists in 'demo'/'org_a'.
    await client.query("INSERT INTO customers (org_id, customer_id, name, email, city) VALUES ('org_b', 1, 'B Shop', 'b@b.example', 'Multan')");
    await client.query("INSERT INTO orders (org_id, order_id, customer_id, order_date) VALUES ('org_b', 'SO-9999', 1, '2026-11-01')");
    await expectRefused(
      "INSERT INTO order_items (org_id, order_id, line_no, product_id, quantity, unit_price) VALUES ('org_b', 'SO-9999', 1, $1, 1, 100)",
      [demoProduct.product_id],
      /foreign key/,
    );
  });
});

describe("the copy we keep on purpose (unit_price)", () => {
  it("a catalog price rise does not change past sales", async () => {
    const before = await answerQuestion(query, "demo", "monthly_revenue", ALL_TIME, 5);
    await client.query("UPDATE products SET list_price = list_price * 1.5 WHERE org_id = 'demo'");
    const after = await answerQuestion(query, "demo", "monthly_revenue", ALL_TIME, 5);
    expect(after).toEqual(before);
  });

  it("price_history shows the July price rise for Basmati rice", async () => {
    const rows = await answerQuestion(query, "demo", "price_history", ALL_TIME, 5);
    const basmati = rows.filter((r) => r.product === "Basmati Rice 5kg").map((r) => r.unit_price);
    expect(basmati).toEqual([1850, 1990]);
  });
});

describe("the ten business questions", () => {
  it("every question runs and returns rows for the demo company", async () => {
    for (const q of QUESTION_NAMES) {
      const range = q === "lapsed_customers" ? resolvePeriod("all_time", "2026-11") : ALL_TIME;
      const rows = await answerQuestion(query, "demo", q, range, 5);
      expect(rows.length, q).toBeGreaterThan(0);
    }
  });

  it("ranked lists respect the limit and are sorted", async () => {
    const top = await answerQuestion(query, "demo", "top_products", ALL_TIME, 3);
    expect(top).toHaveLength(3);
    const revenues = top.map((r) => Number(r.revenue));
    expect([...revenues].sort((a, b) => b - a)).toEqual(revenues);
  });

  it("monthly revenue adds up to the same total as average_order_value", async () => {
    const months = await answerQuestion(query, "demo", "monthly_revenue", ALL_TIME, 5);
    const [aov] = await answerQuestion(query, "demo", "average_order_value", ALL_TIME, 5);
    expect(months).toHaveLength(12);
    const sum = months.reduce((s, r) => s + Number(r.revenue), 0);
    expect(Math.round(sum)).toBe(Math.round(Number(aov?.revenue)));
    expect(aov?.orders).toBe(209);
  });

  it("finds the catalog products nobody bought (the insert anomaly, solved)", async () => {
    const rows = await answerQuestion(query, "demo", "products_never_sold", ALL_TIME, 5);
    expect(rows.map((r) => r.product)).toEqual(expect.arrayContaining(["Pure Honey 500g", "Corn Flakes 500g", "Floor Cleaner 1L"]));
  });

  it("a month with no sales gives empty answers, not an error", async () => {
    const rows = await answerQuestion(query, "demo", "top_products", resolvePeriod("all_time", "2030-01"), 5);
    expect(rows).toEqual([]);
  });
});

describe("compare_designs: the anomalies of the flat sheet", () => {
  it("the flat sheet gives Daily Needs two cities; the 3NF table gives one", async () => {
    const { flat, normalized } = await compareDesigns(query, "demo", "customer_cities");
    expect(flat.find((r) => r.email === "owner@dailyneeds.example")?.different_values).toBe(2);
    expect(normalized.find((r) => r.email === "owner@dailyneeds.example")?.city).toBe("Islamabad");
    // 'Lahore' and 'Lahore ' look the same but are two values to the sheet.
    expect(flat.map((r) => r.email)).toContain("hamza@hamzakiryana.example");
  });

  it("finds two spellings of one product and two categories for another", async () => {
    const names = await compareDesigns(query, "demo", "product_names");
    expect(String(names.flat.find((r) => r.product_key === "cookingoil5l")?.spellings)).toContain("Cooking oil 5 L");
    const cats = await compareDesigns(query, "demo", "product_categories");
    expect(String(cats.flat.find((r) => r.product === "Mango Juice 1L")?.categories)).toContain("Snacks");
    expect(cats.normalized.find((r) => r.product === "Mango Juice 1L")?.category).toBe("Tea & Beverages");
  });

  it("the flat sheet under-counts revenue, because multi-value cells can't be added", async () => {
    const { flat, normalized } = await compareDesigns(query, "demo", "revenue_by_city");
    const total = (rows: typeof flat) => rows.reduce((s, r) => s + Number(r.revenue), 0);
    expect(total(flat)).toBeLessThan(total(normalized));
    expect(flat[0]?.rows_skipped_multi_value).toBe(9);
  });
});

describe("tenant isolation: one company never sees another's rows", () => {
  const SECRET = "Leak Test Store";

  beforeEach(async () => {
    // Company A gets the demo data PLUS one customer nobody else has.
    await copyDemoData(async (t, p) => (await client.query(t, p)).rowCount ?? 0, "org_a");
    await client.query(`INSERT INTO customers (org_id, customer_id, name, email, city) VALUES ('org_a', 9001, $1, 'leak@test.example', 'Quetta')`, [SECRET]);
    await client.query(`INSERT INTO orders (org_id, order_id, customer_id, order_date) VALUES ('org_a', 'SO-9001', 9001, '2026-11-15')`);
    await client.query(
      `INSERT INTO order_items (org_id, order_id, line_no, product_id, quantity, unit_price)
       SELECT 'org_a', 'SO-9001', 1, product_id, 500, 99999 FROM products WHERE org_id = 'org_a' ORDER BY product_id LIMIT 1`,
    );
  });

  it("company A sees its own secret customer", async () => {
    const best = await answerQuestion(query, "org_a", "best_customers", ALL_TIME, 1);
    expect(best[0]?.customer).toBe(SECRET);
  });

  it("the demo company never sees company A's customer, in any question or comparison", async () => {
    for (const q of QUESTION_NAMES) {
      const rows = await answerQuestion(query, "demo", q, ALL_TIME, 20);
      expect(JSON.stringify(rows), q).not.toContain(SECRET);
      expect(JSON.stringify(rows), q).not.toContain("Quetta");
    }
    for (const c of COMPARISON_NAMES) {
      const out = await compareDesigns(query, "demo", c);
      expect(JSON.stringify(out), c).not.toContain("Quetta");
    }
  });

  it("a company with no data gets nothing at all, not someone else's rows", async () => {
    expect(await hasSalesData(query, "org_empty")).toBe(false);
    for (const q of QUESTION_NAMES) {
      const rows = await answerQuestion(query, "org_empty", q, ALL_TIME, 20);
      if (q === "average_order_value") expect(rows).toEqual([{ orders: 0, revenue: 0, average_order_value: 0 }]);
      else expect(rows, q).toEqual([]);
    }
    for (const c of COMPARISON_NAMES) {
      const out = await compareDesigns(query, "org_empty", c);
      expect(out.flat, c).toEqual([]);
      expect(out.normalized, c).toEqual([]);
    }
  });
});

describe("describe_schema", () => {
  it("describes the five tables from Postgres's own catalog", async () => {
    const tables = await describeSchema(query);
    expect(tables.map((t) => t.table)).toEqual(["customers", "categories", "products", "orders", "order_items"]);
    const items = tables.find((t) => t.table === "order_items")!;
    expect(items.columns.map((c) => c.name)).toEqual(["org_id", "order_id", "line_no", "product_id", "quantity", "unit_price"]);
    expect(items.columns.find((c) => c.name === "unit_price")?.description).toContain("deliberate copy");
    expect(items.constraints.filter((c) => c.kind === "foreign key")).toHaveLength(2);
    expect(items.description).toContain("price actually paid");
  });
});
