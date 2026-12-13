import type { Query, Row } from "./db";

// ---------------------------------------------------------------------------
// FIXED SQL ONLY. Every query the server can run is written out in this file,
// reviewed, and run with parameters. The model picks a question by NAME and
// fills in a few typed options; it can never send SQL of its own.
//
// Every business query has `org_id = $1` and $1 is ALWAYS the caller's company
// from the verified token (see index.ts), never a tool argument. Since step 06
// the database enforces the same rule a second time with row-level security,
// and every query runs inside db.forTenant (see db.ts). We keep `org_id = $1`
// anyway: if a policy is ever dropped by mistake, this filter still holds, and
// the query check (test/query-check.test.ts) fails any query that forgets it.
//
// Numbers are cast in SQL (::float8, ::int) and dates formatted as text, so the
// Worker's driver and node-postgres in the tests return exactly the same values.
// ---------------------------------------------------------------------------

// ---- Periods: the model says "last_month", the server works out the dates ----

export const PERIODS = [
  "last_month",
  "this_month",
  "last_3_months",
  "this_quarter",
  "last_quarter",
  "last_12_months",
  "this_year",
  "last_year",
  "this_fiscal_year",
  "last_fiscal_year",
  "all_time",
] as const;
export type Period = (typeof PERIODS)[number];

export interface DateRange {
  label: string;
  from: string; // inclusive, YYYY-MM-DD
  to: string; // exclusive, YYYY-MM-DD
}

const iso = (d: Date) => d.toISOString().slice(0, 10);
const monthStart = (y: number, m: number) => new Date(Date.UTC(y, m, 1)); // m is 0-based and may overflow

// `month` ("2026-11") wins over `period` when given. `today` is a parameter so
// the tests can fix the date. `fiscalStart` is the month (1 to 12) in which the
// company's fiscal year begins, from its settings.
export function resolvePeriod(period: Period, month: string | undefined, today: Date = new Date(), fiscalStart = 1): DateRange {
  if (month) {
    const [y, m] = month.split("-").map(Number) as [number, number];
    return { label: month, from: iso(monthStart(y, m - 1)), to: iso(monthStart(y, m)) };
  }
  const y = today.getUTCFullYear();
  const m = today.getUTCMonth();
  switch (period) {
    case "this_month":
      return { label: "this month", from: iso(monthStart(y, m)), to: iso(monthStart(y, m + 1)) };
    case "last_month":
      return { label: "last month", from: iso(monthStart(y, m - 1)), to: iso(monthStart(y, m)) };
    case "last_3_months":
      return { label: "the last 3 full months", from: iso(monthStart(y, m - 3)), to: iso(monthStart(y, m)) };
    case "last_12_months":
      return { label: "the last 12 full months", from: iso(monthStart(y, m - 12)), to: iso(monthStart(y, m)) };
    case "this_year":
      return { label: `${y}`, from: `${y}-01-01`, to: `${y + 1}-01-01` };
    case "last_year":
      return { label: `${y - 1}`, from: `${y - 1}-01-01`, to: `${y}-01-01` };
    case "this_quarter":
    case "last_quarter": {
      // Quarters are counted from the fiscal year's first month (January by default).
      const into = (((m - (fiscalStart - 1)) % 3) + 3) % 3; // months already in this quarter
      const first = m - into - (period === "last_quarter" ? 3 : 0);
      const from = iso(monthStart(y, first));
      const last = iso(monthStart(y, first + 2)).slice(0, 7);
      const name = period === "this_quarter" ? "this quarter" : "last quarter";
      return { label: `${name} (${from.slice(0, 7)} to ${last})`, from, to: iso(monthStart(y, first + 3)) };
    }
    case "this_fiscal_year":
    case "last_fiscal_year": {
      // The fiscal year that contains today began this calendar year if we have
      // reached its first month, otherwise the year before.
      const first = fiscalStart - 1;
      const startYear = (m >= first ? y : y - 1) - (period === "last_fiscal_year" ? 1 : 0);
      const from = iso(monthStart(startYear, first));
      const to = iso(monthStart(startYear + 1, first));
      const name = period === "this_fiscal_year" ? "this fiscal year" : "last fiscal year";
      return { label: `${name} (starting ${from.slice(0, 7)})`, from, to };
    }
    case "all_time":
      return { label: "all time", from: "1900-01-01", to: "9999-01-01" };
  }
}

// ---- The ten business questions -------------------------------------------

// Each question names the parameters it uses, in order after $1 (the company):
// "range" adds $2 (from) and $3 (to); "limit" adds the next number.
interface Question {
  summary: string; // shown to the model in the tool description
  sql: string;
  limit: boolean;
}

export const LINES = `
  FROM orders o
  JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id`;
export const IN_RANGE = `o.org_id = $1 AND o.order_date >= $2::date AND o.order_date < $3::date`;
export const REVENUE = `round(sum(i.quantity * i.unit_price), 2)::float8`;

export const QUESTIONS = {
  monthly_revenue: {
    summary: "revenue and number of orders per month",
    limit: false,
    sql: `
SELECT to_char(o.order_date, 'YYYY-MM') AS month,
       count(DISTINCT o.order_id)::int AS orders,
       ${REVENUE} AS revenue
${LINES}
WHERE ${IN_RANGE}
GROUP BY 1
ORDER BY 1`,
  },
  top_products: {
    summary: "best-selling products by revenue",
    limit: true,
    sql: `
SELECT p.name AS product, c.name AS category,
       sum(i.quantity)::int AS units,
       ${REVENUE} AS revenue
${LINES}
JOIN products   p ON p.org_id = i.org_id AND p.product_id = i.product_id
JOIN categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
WHERE ${IN_RANGE}
GROUP BY p.product_id, p.name, c.name
ORDER BY revenue DESC, product
LIMIT $4::int`,
  },
  best_customers: {
    summary: "customers who spent the most",
    limit: true,
    sql: `
SELECT cu.name AS customer, cu.city,
       count(DISTINCT o.order_id)::int AS orders,
       ${REVENUE} AS revenue
${LINES}
JOIN customers cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
WHERE ${IN_RANGE}
GROUP BY cu.customer_id, cu.name, cu.city
ORDER BY revenue DESC, customer
LIMIT $4::int`,
  },
  revenue_by_category: {
    summary: "revenue and units per product category",
    limit: false,
    sql: `
SELECT c.name AS category,
       sum(i.quantity)::int AS units,
       ${REVENUE} AS revenue
${LINES}
JOIN products   p ON p.org_id = i.org_id AND p.product_id = i.product_id
JOIN categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
WHERE ${IN_RANGE}
GROUP BY c.category_id, c.name
ORDER BY revenue DESC, category`,
  },
  revenue_by_city: {
    summary: "revenue, customers and orders per customer city",
    limit: false,
    sql: `
SELECT cu.city,
       count(DISTINCT cu.customer_id)::int AS customers,
       count(DISTINCT o.order_id)::int AS orders,
       ${REVENUE} AS revenue
${LINES}
JOIN customers cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
WHERE ${IN_RANGE}
GROUP BY cu.city
ORDER BY revenue DESC, city`,
  },
  average_order_value: {
    summary: "number of orders, total revenue and average order value",
    limit: false,
    sql: `
SELECT count(DISTINCT o.order_id)::int AS orders,
       coalesce(${REVENUE}, 0) AS revenue,
       coalesce(round(sum(i.quantity * i.unit_price) / nullif(count(DISTINCT o.order_id), 0), 2)::float8, 0) AS average_order_value
${LINES}
WHERE ${IN_RANGE}`,
  },
  repeat_customers: {
    summary: "customers who ordered two or more times",
    limit: true,
    sql: `
SELECT cu.name AS customer, cu.city,
       count(*)::int AS orders,
       to_char(min(o.order_date), 'YYYY-MM-DD') AS first_order,
       to_char(max(o.order_date), 'YYYY-MM-DD') AS last_order
FROM orders o
JOIN customers cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
WHERE ${IN_RANGE}
GROUP BY cu.customer_id, cu.name, cu.city
HAVING count(*) >= 2
ORDER BY orders DESC, customer
LIMIT $4::int`,
  },
  lapsed_customers: {
    summary: "customers who bought before the period but not during it (who stopped buying)",
    limit: true,
    sql: `
SELECT cu.name AS customer, cu.city,
       to_char(max(o.order_date), 'YYYY-MM-DD') AS last_order,
       count(*)::int AS earlier_orders
FROM customers cu
JOIN orders o ON o.org_id = cu.org_id AND o.customer_id = cu.customer_id
WHERE cu.org_id = $1 AND o.order_date < $2::date
  AND NOT EXISTS (
    SELECT 1 FROM orders o2
    WHERE o2.org_id = cu.org_id AND o2.customer_id = cu.customer_id
      AND o2.order_date >= $2::date AND o2.order_date < $3::date)
GROUP BY cu.customer_id, cu.name, cu.city
ORDER BY last_order DESC, customer
LIMIT $4::int`,
  },
  products_never_sold: {
    summary: "catalog products with no sales in the period",
    limit: false,
    sql: `
SELECT p.name AS product, c.name AS category,
       p.list_price::float8 AS list_price
FROM products p
JOIN categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
WHERE p.org_id = $1
  AND NOT EXISTS (
    SELECT 1 FROM order_items i JOIN orders o ON o.org_id = i.org_id AND o.order_id = i.order_id
    WHERE i.org_id = p.org_id AND i.product_id = p.product_id
      AND o.order_date >= $2::date AND o.order_date < $3::date)
ORDER BY category, product`,
  },
  price_history: {
    summary: "each price a product was actually sold at, and when (shows why order_items keeps unit_price)",
    limit: false,
    sql: `
SELECT p.name AS product,
       i.unit_price::float8 AS unit_price,
       p.list_price::float8 AS list_price_today,
       to_char(min(o.order_date), 'YYYY-MM-DD') AS first_sold,
       to_char(max(o.order_date), 'YYYY-MM-DD') AS last_sold,
       count(*)::int AS lines
${LINES}
JOIN products p ON p.org_id = i.org_id AND p.product_id = i.product_id
WHERE ${IN_RANGE}
GROUP BY p.product_id, p.name, i.unit_price, p.list_price
ORDER BY product, first_sold
LIMIT 100`,
  },
} satisfies Record<string, Question>;

export type QuestionName = keyof typeof QUESTIONS;
export const QUESTION_NAMES = Object.keys(QUESTIONS) as [QuestionName, ...QuestionName[]];

export async function answerQuestion(query: Query, orgId: string, name: QuestionName, range: DateRange, limit: number): Promise<Row[]> {
  const q: Question = QUESTIONS[name];
  const params: unknown[] = [orgId, range.from, range.to];
  if (q.limit) params.push(limit);
  return query(q.sql, params);
}

// Does this company have any sales data at all? Used to give a helpful message.
export async function hasSalesData(query: Query, orgId: string): Promise<boolean> {
  const rows = await query("SELECT EXISTS (SELECT 1 FROM orders WHERE org_id = $1) AS has", [orgId]);
  return rows[0]?.has === true;
}

// ---- compare_designs: the same question, flat spreadsheet vs 3NF tables ----

interface Comparison {
  summary: string;
  flatSql: string;
  normalizedSql: string;
  why: string; // the lesson, for the model to explain
}

// In the flat sheet some cells hold "A, B". These helpers split them so the flat
// queries see one product per row, the best a spreadsheet user could do.
const FLAT_PARTS = `
  FROM staging.flat_sales f
  CROSS JOIN LATERAL unnest(string_to_array(f.product_names, ','), string_to_array(f.categories, ','))
       AS part(product, category)
  WHERE f.org_id = $1`;

export const COMPARISONS = {
  customer_cities: {
    summary: "which city each customer is in",
    flatSql: `
SELECT f.customer_email AS email,
       string_agg(DISTINCT '"' || f.customer_city || '"', ', ') AS cities,
       count(DISTINCT f.customer_city)::int AS different_values
FROM staging.flat_sales f
WHERE f.org_id = $1
GROUP BY f.customer_email
HAVING count(DISTINCT f.customer_city) > 1
ORDER BY email`,
    normalizedSql: `
SELECT email, city FROM customers
WHERE org_id = $1 AND email IN (
  SELECT lower(btrim(customer_email)) FROM staging.flat_sales WHERE org_id = $1
  GROUP BY 1 HAVING count(DISTINCT customer_city) > 1)
ORDER BY email`,
    why:
      "UPDATE ANOMALY. The flat sheet stores the city on every order line, so when a shop moved (or someone typed 'Lahore ' with a space) only some rows changed and the customer now has two cities. In 3NF the city is stored once, in customers, so there is only one answer and one place to change it.",
  },
  customer_names: {
    summary: "how each customer's name is written",
    flatSql: `
SELECT f.customer_email AS email,
       string_agg(DISTINCT '"' || f.customer_name || '"', ', ') AS names
FROM staging.flat_sales f
WHERE f.org_id = $1
GROUP BY f.customer_email
HAVING count(DISTINCT f.customer_name) > 1
ORDER BY email`,
    normalizedSql: `
SELECT email, name FROM customers
WHERE org_id = $1 AND email IN (
  SELECT lower(btrim(customer_email)) FROM staging.flat_sales WHERE org_id = $1
  GROUP BY 1 HAVING count(DISTINCT customer_name) > 1)
ORDER BY email`,
    why:
      "The same shop is typed two ways, so a report grouped by name counts it as two customers and splits its spending. In 3NF the customer is one row, identified by email, and every order points to it.",
  },
  product_names: {
    summary: "how each product's name is written",
    flatSql: `
SELECT lower(regexp_replace(btrim(part.product), '\\s', '', 'g')) AS product_key,
       string_agg(DISTINCT '"' || btrim(part.product) || '"', ', ') AS spellings
${FLAT_PARTS}
GROUP BY 1
HAVING count(DISTINCT btrim(part.product)) > 1
ORDER BY 1`,
    normalizedSql: `
SELECT lower(regexp_replace(name, '\\s', '', 'g')) AS product_key, name
FROM products WHERE org_id = $1
ORDER BY 1`,
    why:
      "The flat sheet repeats the product name on every line, so a typo ('Cooking oil 5 L') creates what looks like a second product, and its sales disappear from the real one's totals. In 3NF each product is one row and lines point to it by product_id.",
  },
  product_categories: {
    summary: "which category each product is filed under",
    flatSql: `
SELECT btrim(part.product) AS product,
       string_agg(DISTINCT '"' || btrim(part.category) || '"', ', ') AS categories
${FLAT_PARTS}
GROUP BY 1
HAVING count(DISTINCT btrim(part.category)) > 1
ORDER BY 1`,
    normalizedSql: `
SELECT p.name AS product, c.name AS category
FROM products p JOIN categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
WHERE p.org_id = $1
ORDER BY 1`,
    why:
      "TRANSITIVE DEPENDENCY (the 3NF rule). The category depends on the product, not on the order line, yet the flat sheet stores it on every line, so 'Mango Juice 1L' is under two categories and category totals are wrong. In 3NF the category is stored once, on the product.",
  },
  revenue_by_city: {
    summary: "total revenue per city",
    flatSql: `
SELECT '"' || f.customer_city || '"' AS city,
       round(sum(f.unit_prices::numeric * f.quantities::int), 2)::float8 AS revenue,
       (SELECT count(*)::int FROM staging.flat_sales x WHERE x.org_id = $1 AND x.unit_prices LIKE '%,%') AS rows_skipped_multi_value
FROM staging.flat_sales f
WHERE f.org_id = $1 AND f.unit_prices NOT LIKE '%,%'
GROUP BY f.customer_city
ORDER BY revenue DESC`,
    normalizedSql: `
SELECT cu.city, round(sum(i.quantity * i.unit_price), 2)::float8 AS revenue
FROM orders o
JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
JOIN customers  cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
WHERE o.org_id = $1
GROUP BY cu.city
ORDER BY revenue DESC`,
    why:
      "Three problems at once. (1) 1NF: rows with two prices in one cell ('1650, 1300') cannot be added up, so the flat total is too low. (2) 'Lahore' and 'Lahore ' (with a space) are counted as two cities. (3) A customer who moved has revenue split across two cities. The 3NF tables give one consistent answer.",
  },
} satisfies Record<string, Comparison>;

export type ComparisonName = keyof typeof COMPARISONS;
export const COMPARISON_NAMES = Object.keys(COMPARISONS) as [ComparisonName, ...ComparisonName[]];

export async function compareDesigns(query: Query, orgId: string, name: ComparisonName) {
  const c: Comparison = COMPARISONS[name];
  const flat = await query(c.flatSql, [orgId]);
  const normalized = await query(c.normalizedSql, [orgId]);
  return { flat, normalized, why: c.why };
}

// ---- describe_schema --------------------------------------------------------

export const BUSINESS_TABLES = ["customers", "categories", "products", "orders", "order_items"] as const;

export interface TableInfo {
  table: string;
  description: string;
  columns: { name: string; type: string; nullable: boolean; description: string | null }[];
  constraints: { kind: "primary key" | "foreign key" | "unique" | "check"; definition: string }[];
}

// Reads Postgres's own catalog, so the answer always matches the real tables.
// Not company-specific: every company has the same design, only the rows differ.
export async function describeSchema(query: Query): Promise<TableInfo[]> {
  const tables = [...BUSINESS_TABLES];
  // One after another: a transaction is ONE connection, which runs one query at
  // a time (pg 9 will refuse a second query while one is running).
  const columns = await query(
    `SELECT c.table_name, c.column_name, c.data_type, (c.is_nullable = 'YES') AS nullable,
            col_description(format('public.%I', c.table_name)::regclass, c.ordinal_position) AS description
     FROM information_schema.columns c
     WHERE c.table_schema = 'public' AND c.table_name = ANY($1::text[])
     ORDER BY c.table_name, c.ordinal_position`,
    [tables],
  );
  const constraints = await query(
    `SELECT cl.relname AS table_name, con.contype AS kind, pg_get_constraintdef(con.oid) AS definition
     FROM pg_constraint con JOIN pg_class cl ON cl.oid = con.conrelid
     JOIN pg_namespace n ON n.oid = cl.relnamespace
     WHERE n.nspname = 'public' AND cl.relname = ANY($1::text[]) AND con.contype IN ('p', 'f', 'u', 'c')
     ORDER BY cl.relname, array_position(ARRAY['p','f','u','c']::"char"[], con.contype), con.conname`,
    [tables],
  );
  const comments = await query(
    `SELECT t AS table_name, obj_description(format('public.%I', t)::regclass, 'pg_class') AS description
     FROM unnest($1::text[]) AS t`,
    [tables],
  );
  const KIND = { p: "primary key", f: "foreign key", u: "unique", c: "check" } as const;
  return tables.map((table) => ({
    table,
    description: String(comments.find((r) => r.table_name === table)?.description ?? ""),
    columns: columns
      .filter((r) => r.table_name === table)
      .map((r) => ({
        name: String(r.column_name),
        type: String(r.data_type),
        nullable: r.nullable === true,
        description: r.description == null ? null : String(r.description),
      })),
    constraints: constraints
      .filter((r) => r.table_name === table)
      .map((r) => ({ kind: KIND[String(r.kind) as keyof typeof KIND], definition: String(r.definition) })),
  }));
}
