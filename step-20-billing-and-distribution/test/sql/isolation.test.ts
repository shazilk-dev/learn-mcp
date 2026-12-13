// THE DATA MATRIX and THE ROLE CHECK (book lessons 19.8 to 19.12), against a
// REAL Postgres: your test database (DATABASE_URL in .dev.vars, the OWNER
// connection string). Run `npm run db:migrate` first, then `npm run test:sql`.
//
// How it works: each test opens a transaction as the owner, builds two
// companies, then switches to the Worker's role with SET LOCAL ROLE
// app_connector, so everything after that runs with exactly the rights and the
// row-level security the deployed Worker has. ROLLBACK at the end removes it
// all. (Two tests need real COMMITs on separate connections; they clean up
// after themselves.)
//
//   Company A ("matrix-a"): a copy of the demo company (209 orders).
//   Company B ("matrix-b"): a small rival with names that must NEVER show up
//                           in anything company A sees.
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { tenantDb, type Db, type Query, type Row } from "../../src/db";
import { copyDemoData } from "../../db/seed";
import { COMPARISON_NAMES, QUESTION_NAMES, answerQuestion, compareDesigns, resolvePeriod } from "../../src/sales";
import { GROUPINGS, createOrder, findCustomersAndProducts, listOrders, salesSummary } from "../../src/orders";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("Set DATABASE_URL (the OWNER string of your test database; see .dev.vars.example) in .dev.vars, then run npm run db:migrate and npm run test:sql.");

const A = "matrix-a";
const B = "matrix-b";
// Anything of B's. (Not its id 5000: that number can appear in A's revenue figures.)
const SECRET = /rival|SO-9001|secret/i;
const ALL_TIME = resolvePeriod("all_time", undefined);

const COMPANY_TABLES = [
  "customers",
  "categories",
  "products",
  "orders",
  "order_items",
  "order_counters",
  "tenants",
  "company_settings",
  "company_playbook",
  "imports",
  "import_rows",
  "sales_reports",
  "event_counters",
  "event_outbox",
  "audit_log",
  "policy_documents",
  "policy_passages",
  // Step 20: billing.
  "company_billing",
  "checkout_sessions",
  "stripe_events",
  "staging.flat_sales",
  "staging.sales_1nf",
  "staging.orders_2nf",
  "staging.order_lines_2nf",
] as const;

const client = new pg.Client({ connectionString: url });
const sql = async (text: string, params: unknown[] = []) => (await client.query(text, params)).rows as Row[];
const one = async (text: string, params: unknown[] = []) => (await sql(text, params))[0] ?? {};
const asConnector = () => sql("SET LOCAL ROLE app_connector");
const setCompany = (org: string | null) => sql("SELECT set_config('app.tenant_id', $1, true)", [org ?? ""]);
// An empty setting is what Postgres returns after a transaction-local setting
// ends; the policies compare org_id = '' and match nothing. NULL (never set at
// all in this session) matches nothing too.

// Runs SQL that MUST fail, without breaking the surrounding transaction.
async function refused(text: string, params: unknown[] = []): Promise<string> {
  await client.query("SAVEPOINT attempt");
  try {
    await client.query(text, params);
  } catch (error) {
    await client.query("ROLLBACK TO SAVEPOINT attempt");
    return String((error as Error).message);
  }
  await client.query("ROLLBACK TO SAVEPOINT attempt");
  throw new Error(`expected this to be refused, but it ran: ${text}`);
}

// The REAL forTenant from src/db.ts, on our test connection. BEGIN and COMMIT
// become a SAVEPOINT and its RELEASE, so every tool call stays inside the
// test's own transaction and is rolled back with it.
const savepointDb: Db = tenantDb(async () => ({
  conn: {
    query: async (text: string, params?: unknown[]) => {
      const mapped = text === "BEGIN" ? "SAVEPOINT tool" : text === "COMMIT" ? "RELEASE SAVEPOINT tool" : text === "ROLLBACK" ? "ROLLBACK TO SAVEPOINT tool" : text;
      return { rows: (await client.query(mapped, params)).rows as Row[] };
    },
  },
  release: async () => undefined,
}));

// Company B: distinct names, an id A does not have (5000), and an order number
// A will never reach (SO-9001).
async function buildCompanies() {
  await copyDemoData(async (text, params) => (await client.query(text, params)).rowCount ?? 0, A);
  await sql(`INSERT INTO categories (org_id, category_id, name) VALUES ($1, 5000, 'Rival Secret Category')`, [B]);
  await sql(`INSERT INTO products (org_id, product_id, category_id, name, list_price) VALUES ($1, 5000, 5000, 'Rival Secret Product', 999)`, [B]);
  await sql(`INSERT INTO customers (org_id, customer_id, name, email, city) VALUES ($1, 5000, 'Rival Secret Traders', 'secret@rival.example', 'Rivaltown')`, [B]);
  await sql(`INSERT INTO orders (org_id, order_id, customer_id, order_date) VALUES ($1, 'SO-9001', 5000, '2026-06-15')`, [B]);
  await sql(`INSERT INTO order_items (org_id, order_id, line_no, product_id, quantity, unit_price) VALUES ($1, 'SO-9001', 1, 5000, 7, 999)`, [B]);
  await sql(`INSERT INTO order_counters (org_id, next_no) VALUES ($1, 9002), ($2, 210)`, [B, A]);
  // Both companies have settings and a tenant record, so "sees only its own"
  // is tested on those tables too.
  await sql(`INSERT INTO company_settings (org_id, currency) VALUES ($1, 'PKR'), ($2, 'USD')`, [A, B]);
  await sql(`INSERT INTO company_playbook (org_id, sign_off_steps) VALUES ($1, '["Manager signs"]'), ($2, '["Rival Secret sign-off"]')`, [A, B]);
  await sql(
    `INSERT INTO tenants (org_id, tier, db_binding) VALUES ($1, 'enterprise', 'HYPERDRIVE_MATRIX_A'), ($2, 'enterprise', 'HYPERDRIVE_MATRIX_B')`,
    [A, B],
  );
  await sql(
    `INSERT INTO staging.flat_sales (org_id, order_ref, order_date, customer_name, customer_email, customer_city, product_names, categories, unit_prices, quantities)
     VALUES ($1, 'SO-9001', '2026-06-15', 'Rival Secret Traders', 'secret@rival.example', 'Rivaltown', 'Rival Secret Product', 'Rival Secret Category', '999', '7')`,
    [B],
  );
  await sql(
    `INSERT INTO staging.orders_2nf (org_id, order_ref, order_date, customer_name, customer_email, customer_city)
     VALUES ($1, 'SO-9001', '2026-06-15', 'Rival Secret Traders', 'secret@rival.example', 'Rivaltown')`,
    [B],
  );
  // One import with one failed row each (step 12).
  for (const [org, reason] of [[A, "No customer has that name."], [B, "Rival secret reason"]] as const) {
    await sql(`INSERT INTO imports (org_id, import_id, created_by, csv_sha256, total_rows) VALUES ($1, 'imp-matrix', 'u', 'h', 1)`, [org]);
    await sql(`INSERT INTO import_rows (org_id, import_id, row_no, status, reason) VALUES ($1, 'imp-matrix', 1, 'failed', $2)`, [org, reason]);
  }
  // One saved report per company (step 13). B's report names the SECRET
  // customer, so a leak of the report row is caught like any other.
  for (const [org, customer] of [[A, "City Mart"], [B, "Rival Secret Traders"]] as const) {
    await sql(
      `INSERT INTO sales_reports (org_id, report_id, year, from_month, months, requested_by, status, current_step, report)
       VALUES ($1, 'rep-matrix', 2026, '2026-01-01', 12, 'u', 'awaiting_approval', 'waiting for an admin to approve', $2::jsonb)`,
      [org, JSON.stringify({ top_customers: [{ name: customer, orders: 1, revenue: 1 }] })],
    );
  }
  // One event per company (step 15). B's event names the SECRET customer, so a
  // leak of an outbox row is caught like any other.
  for (const [org, customer] of [[A, "City Mart"], [B, "Rival Secret Traders"]] as const) {
    await sql(`INSERT INTO event_counters (org_id, last_seq) VALUES ($1, 1)`, [org]);
    await sql(`INSERT INTO event_outbox (org_id, seq, name, data) VALUES ($1, 1, 'order.created', $2::jsonb)`, [org, JSON.stringify({ order_id: "SO-1", customer, total: 1 })]);
  }
  // One audit row per company (step 16). B's actor id contains the SECRET word, so a leak is caught.
  for (const [org, actor] of [[A, "user-a"], [B, "secret-user-b"]] as const) {
    await sql(`INSERT INTO audit_log (org_id, actor_kind, actor, action, outcome, request_id, ms) VALUES ($1, 'user', $2, 'list_orders', 'ok', 'req-1', 3)`, [org, actor]);
  }
  // Billing rows for both companies (step 20). B's ids contain the SECRET word.
  for (const [org, name] of [[A, "matrixa"], [B, "rivalsecret"]] as const) {
    await sql(`INSERT INTO company_billing (org_id, plan, status, stripe_subscription_id) VALUES ($1, 'pro', 'active', $2)`, [org, `sub_test_${name}`]);
    await sql(`INSERT INTO checkout_sessions (org_id, session_id, plan, created_by) VALUES ($1, $2, 'pro', 'u')`, [org, `cs_test_${name}`]);
    await sql(`INSERT INTO stripe_events (org_id, event_id, type, created) VALUES ($1, $2, 'checkout.session.completed', 1)`, [org, `evt_test_${name}`]);
  }
  // One policy document per company. B's text contains the SECRET words, so
  // any leak of a passage is caught by the same checks as every other table.
  const zero = `[${new Array(1024).fill(0).join(",")}]`;
  for (const [org, text] of [[A, "Discounts above ten percent need approval."], [B, "Rival secret rule: give the rival 90 percent."]] as const) {
    await sql(`INSERT INTO policy_documents (org_id, document_id, title) VALUES ($1, 'discounts', 'Discounts')`, [org]);
    await sql(
      `INSERT INTO policy_passages (org_id, document_id, line, content, embedding, embedding_model, embedded_sha256)
       VALUES ($1, 'discounts', 1, $2, $3::vector, 'test', text_sha256($2))`,
      [org, text, zero.replace("[0", "[1")],
    );
  }
}

beforeAll(async () => {
  await client.connect();
  const ran = await one("SELECT count(*)::int AS n FROM schema_migrations WHERE name LIKE '0007%'");
  if (ran.n !== 1) throw new Error("Row-level security is not migrated yet. Run npm run db:migrate first.");
});
afterAll(() => client.end());
beforeEach(async () => {
  await client.query("BEGIN");
  await buildCompanies();
});
afterEach(() => client.query("ROLLBACK"));

// ---------------------------------------------------------------------------
describe("matrix 1: reads. Each company sees only its own rows; no company sees nothing", () => {
  for (const table of COMPANY_TABLES) {
    it(table, async () => {
      // Counted by the owner first (the owner skips row-level security).
      const truth = await one(
        `SELECT count(*) FILTER (WHERE org_id = $1)::int AS a, count(*) FILTER (WHERE org_id = $2)::int AS b FROM ${table}`,
        [A, B],
      );
      await asConnector();

      // No company set: the policies compare org_id with NULL, nothing matches.
      expect((await one(`SELECT count(*)::int AS n FROM ${table}`)).n, "no company set").toBe(0);

      await setCompany(A);
      const seenA = await one(`SELECT count(*)::int AS n, count(*) FILTER (WHERE org_id <> $1)::int AS other FROM ${table}`, [A]);
      expect(seenA.other, "A sees a row of another company").toBe(0);
      expect(seenA.n, "A sees all of its own rows").toBe(truth.a);

      await setCompany(B);
      const seenB = await one(`SELECT count(*)::int AS n, count(*) FILTER (WHERE org_id <> $1)::int AS other FROM ${table}`, [B]);
      expect(seenB.other, "B sees a row of another company").toBe(0);
      expect(seenB.n, "B sees all of its own rows").toBe(truth.b);
    });
  }

  it("positive control: company A really has rows in every table it should (so '0 leaked' means something)", async () => {
    await asConnector();
    await setCompany(A);
    for (const table of COMPANY_TABLES) {
      if (table === "staging.sales_1nf" || table === "staging.order_lines_2nf" || table === "staging.orders_2nf") continue; // only the demo company went through the 1NF/2NF steps
      expect((await one(`SELECT count(*)::int AS n FROM ${table}`)).n, table).toBeGreaterThan(0);
    }
  });
});

// ---------------------------------------------------------------------------
describe("matrix 2: refused writes", () => {
  beforeEach(async () => {
    await asConnector();
    await setCompany(A);
  });

  it("WITH CHECK refuses writing a row for another company", async () => {
    expect(await refused(`INSERT INTO orders (org_id, order_id, customer_id, order_date) VALUES ($1, 'SO-7777', 5000, '2026-01-01')`, [B])).toMatch(
      /row-level security/,
    );
    expect(
      await refused(`INSERT INTO order_items (org_id, order_id, line_no, product_id, quantity, unit_price) VALUES ($1, 'SO-9001', 2, 5000, 1, 1)`, [B]),
    ).toMatch(/row-level security/);
    expect(await refused(`INSERT INTO order_counters (org_id, next_no) VALUES ('matrix-c', 1)`)).toMatch(/row-level security/);
  });

  it("a composite foreign key refuses a line of A that points at B's order", async () => {
    expect(
      await refused(`INSERT INTO order_items (org_id, order_id, line_no, product_id, quantity, unit_price) VALUES ($1, 'SO-9001', 1, 1, 1, 1)`, [A]),
    ).toMatch(/foreign key/);
  });

  it("an UPDATE of another company's counter finds no row (USING hides it)", async () => {
    const res = await client.query("UPDATE order_counters SET next_no = 1 WHERE org_id = $1", [B]);
    expect(res.rowCount).toBe(0);
  });

  it("the connector may not UPDATE, DELETE or TRUNCATE business rows, nor add customers or products", async () => {
    expect(await refused("UPDATE orders SET order_date = order_date")).toMatch(/permission denied/);
    expect(await refused("DELETE FROM order_items")).toMatch(/permission denied/);
    expect(await refused("TRUNCATE orders CASCADE")).toMatch(/permission denied/);
    expect(await refused(`INSERT INTO customers (org_id, name, email, city) VALUES ($1, 'X', 'x@x.example', 'X')`, [A])).toMatch(/permission denied/);
    expect(await refused("SELECT * FROM schema_migrations")).toMatch(/permission denied/);
    expect(await refused("CREATE TABLE public.sneaky (id int)")).toMatch(/permission denied/);
  });
});

// ---------------------------------------------------------------------------
describe("matrix 3: nothing carries over between transactions on one pooled connection", () => {
  // A second connection that behaves like a pooled Hyperdrive connection: the
  // same session is reused by request after request, each one its own
  // transaction. It is the connector for the whole session.
  const pooled = new pg.Client({ connectionString: url });
  const count = async () => Number((await pooled.query("SELECT count(*)::int AS n FROM orders")).rows[0].n);
  beforeAll(async () => {
    await pooled.connect();
    await pooled.query("SET ROLE app_connector");
  });
  afterAll(() => pooled.end());

  // 60 transactions = about 240 round trips. Over a home internet link to Neon
  // that takes up to a minute; on a fast link it takes a second. (The book
  // runs 200; the point is the same: many turns on ONE connection.)
  it("60 transactions alternating 'demo', a company with no rows, and no company: each sees only its own", { timeout: 180_000 }, async () => {
    const demo = Number((await one("SELECT count(*)::int AS n FROM orders WHERE org_id = 'demo'")).n);
    expect(demo).toBeGreaterThan(0);
    for (let i = 0; i < 60; i++) {
      const org = ["demo", "nobody", null][i % 3];
      await pooled.query("BEGIN");
      if (org) await pooled.query("SELECT set_config('app.tenant_id', $1, true)", [org]);
      expect(await count(), `transaction ${i} as ${org}`).toBe(org === "demo" ? demo : 0);
      await pooled.query("COMMIT");
    }
  });

  it("control: with `false` the setting OUTLIVES the transaction, which is the bug true prevents", async () => {
    await pooled.query("BEGIN");
    await pooled.query("SELECT set_config('app.tenant_id', 'demo', false)");
    await pooled.query("COMMIT");
    // The next "request" on this connection never set a company, yet sees demo's orders.
    await pooled.query("BEGIN");
    expect(await count()).toBeGreaterThan(0);
    await pooled.query("COMMIT");
    await pooled.query("RESET app.tenant_id"); // clean up the connection
    expect(await count()).toBe(0);
  });
});

// ---------------------------------------------------------------------------
describe("matrix 4: through the tools' own code, as company A", () => {
  beforeEach(asConnector);
  const asA = <T>(work: (q: Query) => Promise<T>) => savepointDb.forTenant(A, work);

  it("every business question shows A's numbers and nothing of B's", async () => {
    let answered = 0;
    for (const q of QUESTION_NAMES) {
      const rows = await asA((query) => answerQuestion(query, A, q, ALL_TIME, 20));
      if (rows.length) answered++; // some questions (e.g. lapsed customers) can rightly be empty
      expect(JSON.stringify(rows), q).not.toMatch(SECRET);
    }
    expect(answered).toBeGreaterThanOrEqual(QUESTION_NAMES.length - 2);
  });

  it("every comparison topic, every summary grouping, list_orders and the lookup: nothing of B's", async () => {
    for (const t of COMPARISON_NAMES) {
      const r = await asA((query) => compareDesigns(query, A, t));
      expect(JSON.stringify(r), t).not.toMatch(SECRET);
    }
    for (const g of GROUPINGS) {
      const r = await asA((query) => salesSummary(query, A, g, ALL_TIME, 25));
      expect(r.rows.length, g).toBeGreaterThan(0);
      expect(JSON.stringify(r), g).not.toMatch(SECRET);
    }
    // Page through ALL of A's orders: 209, and never SO-9001.
    let cursor: string | undefined;
    let seen = 0;
    do {
      const page = await asA((query) => listOrders(query, A, {}, 50, cursor));
      expect(JSON.stringify(page.orders)).not.toMatch(SECRET);
      seen += page.orders.length;
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
    expect(seen).toBe(209);
    for (const text of ["rival", "secret", "Rivaltown"]) {
      const found = await asA((query) => findCustomersAndProducts(query, A, text));
      expect(found, text).toEqual({ customers: [], products: [] });
    }
  });

  it("B's real customer id and a made-up id get exactly the same 'not found'", async () => {
    const attempt = async (customerId: number) => {
      try {
        await asA((query) => createOrder(query, A, "user-a", { customerId, orderDate: "2026-12-01", lines: [{ productId: 1, quantity: 1 }] }));
        return "created";
      } catch (error) {
        return String((error as Error).message);
      }
    };
    const rivals = await attempt(5000); // exists, in company B
    const nobody = await attempt(5001); // exists nowhere
    expect(rivals.replace("5000", "#")).toBe(nobody.replace("5001", "#"));
    expect(rivals).toContain("No customer with id 5000");
    // B's product too.
    const product = await asA((query) =>
      createOrder(query, A, "user-a", { customerId: 1, orderDate: "2026-12-01", lines: [{ productId: 5000, quantity: 1 }] }),
    ).catch((e: Error) => e.message);
    expect(product).toContain("No product with id 5000 in your company");
  });

  it("create_order writes A's order with the current list price, the next number and who made it", async () => {
    const order = await asA((query) =>
      createOrder(query, A, "user-a", { customerId: 1, orderDate: "2026-12-01", lines: [{ productId: 1, quantity: 2 }, { productId: 2, quantity: 1 }] }),
    );
    expect(order.order_id).toBe("SO-0210");
    const prices = await asA((query) => query("SELECT product_id::int AS id, list_price::float8 AS p FROM products WHERE org_id = $1 AND product_id IN (1, 2) ORDER BY 1", [A]));
    expect(order.lines.map((l) => l.unit_price)).toEqual(prices.map((r) => r.p));
    const saved = await asA((query) => query("SELECT created_by FROM orders WHERE org_id = $1 AND order_id = 'SO-0210'", [A]));
    expect(saved).toEqual([{ created_by: "user-a" }]);
    // B's counter did not move.
    await sql("RESET ROLE");
    expect((await one("SELECT next_no FROM order_counters WHERE org_id = $1", [B])).next_no).toBe(9002);
  });

  it("a failed create_order leaves nothing behind (all or nothing)", async () => {
    const before = await asA((query) => query("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [A]));
    // The product exists, so the order row is written; then the line breaks a CHECK
    // (quantity must be > 0), which the tool's own validation would normally stop.
    const result = await asA((query) =>
      createOrder(query, A, "user-a", { customerId: 1, orderDate: "2026-12-01", lines: [{ productId: 1, quantity: 0 }] }),
    ).catch((e: Error) => e.message);
    expect(result).toMatch(/check constraint/);
    const after = await asA((query) => query("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [A]));
    expect(after).toEqual(before);
  });
});

// ---------------------------------------------------------------------------
describe("matrix 5: concurrent orders get unique numbers (real transactions, real connections)", () => {
  const C = "matrix-c";
  const owner = new pg.Client({ connectionString: url });
  const cleanUp = async () => {
    for (const t of ["order_items", "orders", "order_counters", "products", "customers", "categories"])
      await owner.query(`DELETE FROM ${t} WHERE org_id = $1`, [C]);
    await owner.query(`DELETE FROM staging.flat_sales WHERE org_id = $1`, [C]);
  };
  beforeAll(async () => {
    await owner.connect();
    await cleanUp();
    await owner.query("BEGIN");
    await copyDemoData(async (text, params) => (await owner.query(text, params)).rowCount ?? 0, C);
    await owner.query("COMMIT");
  });
  afterAll(async () => {
    await cleanUp();
    await owner.end();
  });

  it("20 create_order calls at the same moment get 20 different, consecutive numbers", { timeout: 120_000 }, async () => {
    // Each call gets its own connection, logged in as the connector, like 20
    // Worker requests arriving together through Hyperdrive.
    // The 20 orders queue up on this company's counter row (that is the point:
    // it is what keeps the numbers unique). Production allows each query 3
    // seconds; over a slow link from your PC the last order waits longer, so
    // this test allows 60 seconds per query.
    const db = tenantDb(async () => {
      const c = new pg.Client({ connectionString: url });
      await c.connect();
      await c.query("SET ROLE app_connector");
      return { conn: { query: async (t: string, p?: unknown[]) => ({ rows: (await c.query(t, p)).rows as Row[] }) }, release: () => c.end() };
    }, 60_000);
    const orders = await Promise.all(
      Array.from({ length: 20 }, () =>
        db.forTenant(C, (query) => createOrder(query, C, "user-c", { customerId: 1, orderDate: "2026-12-01", lines: [{ productId: 1, quantity: 1 }] })),
      ),
    );
    const numbers = orders.map((o) => o.order_id).sort();
    expect(new Set(numbers).size).toBe(20);
    expect(numbers[0]).toBe("SO-0210");
    expect(numbers.at(-1)).toBe("SO-0229");
  });
});

// ---------------------------------------------------------------------------
describe("the role check (lesson 19.10, gap 3)", () => {
  it("app_connector is not a superuser, has no BYPASSRLS and is not in neon_superuser", async () => {
    const r = await one(
      `SELECT rolsuper, rolbypassrls, rolcreaterole, rolcreatedb,
              EXISTS (SELECT 1 FROM pg_roles s WHERE s.rolname = 'neon_superuser' AND pg_has_role('app_connector', s.oid, 'MEMBER')) AS in_neon_superuser
       FROM pg_roles WHERE rolname = 'app_connector'`,
    );
    expect(r).toEqual({ rolsuper: false, rolbypassrls: false, rolcreaterole: false, rolcreatedb: false, in_neon_superuser: false });
  });

  it("every company table has row-level security ENABLED and FORCED", async () => {
    for (const table of COMPANY_TABLES) {
      const r = await one("SELECT relrowsecurity AS enabled, relforcerowsecurity AS forced FROM pg_class WHERE oid = $1::regclass", [table]);
      expect(r, table).toEqual({ enabled: true, forced: true });
    }
  });

  it("every policy is for app_connector only, with USING and WITH CHECK on the transaction's company", async () => {
    const all = await sql(
      `SELECT schemaname || '.' || tablename AS t, policyname, roles::text[] AS roles, permissive, cmd, qual, with_check FROM pg_policies
       WHERE schemaname IN ('public', 'staging')`,
    );
    // Step 20 adds three policies that are NOT the company rule. Each is pinned
    // here exactly, read-only, so a fourth one or a wider one fails this test:
    //   plans_read          the price list, the same for every company;
    //   *_by_stripe_id      the webhook's lookup: it has no signed-in company,
    //                       so it may read the one row whose Stripe id it holds.
    const byId = (column: string) => `(${column} = current_setting('app.stripe_ref'::text, true))`;
    const EXCEPTIONS: Record<string, string> = {
      plans_read: "true",
      checkout_sessions_by_stripe_id: byId("session_id"),
      company_billing_by_stripe_id: byId("stripe_subscription_id"),
    };
    const policies = all.filter((p) => !(String(p.policyname) in EXCEPTIONS));
    const exceptions = all.filter((p) => String(p.policyname) in EXCEPTIONS);
    expect(exceptions.map((p) => p.policyname).sort()).toEqual(Object.keys(EXCEPTIONS).sort());
    for (const p of exceptions) {
      expect(p.roles, String(p.policyname)).toEqual(["app_connector"]);
      expect(p.cmd, String(p.policyname)).toBe("SELECT");
      expect(p.qual, String(p.policyname)).toBe(EXCEPTIONS[String(p.policyname)]);
      expect(p.with_check, String(p.policyname)).toBeNull();
    }
    expect(policies.length).toBe(COMPANY_TABLES.length);
    const rule = "(org_id = current_setting('app.tenant_id'::text, true))";
    for (const p of policies) {
      expect(p.roles, String(p.policyname)).toEqual(["app_connector"]);
      expect(p.permissive, String(p.policyname)).toBe("PERMISSIVE");
      expect(p.qual, `${p.policyname} USING`).toBe(rule);
      expect(p.with_check, `${p.policyname} WITH CHECK`).toBe(rule);
    }
  });

  it("every unique key on a company table includes org_id (no cross-company 'already exists')", async () => {
    for (const table of COMPANY_TABLES) {
      const keys = await sql(
        `SELECT pg_get_indexdef(i.indexrelid) AS def FROM pg_index i WHERE i.indrelid = $1::regclass AND i.indisunique`,
        [table],
      );
      for (const k of keys) {
        if (table === "staging.flat_sales" && String(k.def).includes("(row_no)")) continue; // the spreadsheet's own row number, never shown
        // Unique across companies on purpose: two companies must never share a
        // dedicated database. Only the owner writes this table.
        if (table === "tenants" && String(k.def).includes("(db_binding)")) continue;
        // Step 20: ids Stripe makes up, unique across companies ON PURPOSE: the
        // webhook finds the company by them, so one id must mean one company.
        // Nothing a user types goes into these columns.
        if (/\((session_id|stripe_subscription_id|event_id)\)/.test(String(k.def))) continue;
        expect(String(k.def), table).toMatch(/\(org_id\b/);
      }
    }
  });

  it("nobody may TRUNCATE; the connector may only add orders, take order numbers and replace policy documents", async () => {
    for (const table of COMPANY_TABLES) {
      const r = await one(
        `SELECT has_table_privilege('app_connector', $1, 'TRUNCATE') AS connector_truncate,
                has_table_privilege(c.relowner, $1::regclass, 'TRUNCATE') AS owner_truncate,
                (SELECT rolsuper FROM pg_roles WHERE oid = c.relowner) AS owner_is_superuser,
                has_table_privilege('app_connector', $1, 'DELETE') AS del,
                has_table_privilege('app_connector', $1, 'UPDATE') AS upd,
                has_table_privilege('app_connector', $1, 'INSERT') AS ins
         FROM pg_class c WHERE c.oid = $1::regclass`,
        [table],
      );
      expect(r.connector_truncate, table).toBe(false);
      // A superuser can always TRUNCATE, whatever was revoked. Neon's owner is not
      // a superuser, but the plain Postgres container in CI connects as one, so
      // the owner check only applies when the owner is an ordinary role.
      if (!r.owner_is_superuser) expect(r.owner_truncate, table).toBe(false);
      // The two policy tables are replaced as a whole by add_policy_document
      // (new version, delete the old passages, insert the new ones), so the
      // connector may write and delete there, and only there.
      const policy = ["policy_documents", "policy_passages"].includes(table);
      expect(r.del, table).toBe(policy);
      expect(r.upd, table).toBe(policy || ["order_counters", "company_settings", "company_playbook", "imports", "sales_reports", "event_counters", "company_billing"].includes(table));
      expect(r.ins, table).toBe(policy || ["orders", "order_items", "order_counters", "company_settings", "company_playbook", "imports", "import_rows", "sales_reports", "event_counters", "event_outbox", "audit_log", "company_billing", "checkout_sessions", "stripe_events"].includes(table));
    }
  });

  it("the connector can run no SECURITY DEFINER function and read no unsafe view", async () => {
    const definers = await sql(
      `SELECT p.oid::regprocedure::text AS f FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE p.prosecdef AND n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname NOT LIKE 'pg\\_%'
         AND has_function_privilege('app_connector', p.oid, 'EXECUTE')`,
    );
    expect(definers).toEqual([]);
    const views = await sql(
      `SELECT c.oid::regclass::text AS v FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname IN ('public', 'staging') AND c.relkind IN ('v', 'm')
         AND has_table_privilege('app_connector', c.oid, 'SELECT')
         AND (c.relkind = 'm' OR NOT coalesce('security_invoker=true' = ANY (c.reloptions), false))`,
    );
    expect(views).toEqual([]);
  });

  it("the connector cannot create anything in the schemas", async () => {
    for (const schema of ["public", "staging"]) {
      expect((await one("SELECT has_schema_privilege('app_connector', $1, 'CREATE') AS c", [schema])).c, schema).toBe(false);
    }
  });
});
