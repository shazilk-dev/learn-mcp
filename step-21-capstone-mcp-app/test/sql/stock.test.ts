// STOCK NEVER GOES BELOW ZERO (PLAN.md change 1), tested as the Worker's role.
//
// The first group runs in a rolled-back transaction. The concurrency group
// needs REAL commits on two separate connections (two people entering sales at
// the same moment), so it uses its own company id and deletes it afterwards.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { connect, removeCompanies, requireMigrations, uniqueCompany } from "./db";

const db = connect();
const ORG = "stock-test-shop";
let productId: number;
let otherId: number;

const onHand = async (id: number) => Number((await db.one("SELECT on_hand FROM stock_on_hand WHERE product_id = $1", [id])).on_hand);
const move = (id: number, qty: number, kind: string) =>
  db.sql("INSERT INTO stock_movements (org_id, product_id, qty_change, kind, created_by) VALUES ($1, $2, $3, $4, 'u')", [ORG, id, qty, kind]);

beforeAll(async () => {
  await db.client.connect();
  await requireMigrations(db.sql, "0006_audit_log.sql");
});
afterAll(() => db.client.end());

describe("one company, as the Worker's role", () => {
  beforeEach(async () => {
    await db.client.query("BEGIN");
    productId = Number((await db.one("INSERT INTO products (org_id, sku, name, category, unit) VALUES ($1, 'OIL-5L', 'Cooking Oil 5 L', 'Oil', 'piece') RETURNING id", [ORG])).id);
    otherId = Number((await db.one("INSERT INTO products (org_id, sku, name, category, unit) VALUES ($1, 'TEA-1', 'Tea 950 g', 'Tea', 'piece') RETURNING id", [ORG])).id);
    await db.asConnector();
    await db.setCompany(ORG);
    await move(productId, 10, "opening");
    await move(otherId, 5, "opening");
  });
  afterEach(() => db.client.query("ROLLBACK"));

  it("selling down to exactly zero is fine; one more is refused, by name of the rule", async () => {
    await move(productId, -10, "sale");
    expect(await onHand(productId)).toBe(0);
    const error = await db.refused("INSERT INTO stock_movements (org_id, product_id, qty_change, kind, created_by) VALUES ($1, $2, -1, 'sale', 'u')", [ORG, productId]);
    expect(error).toMatchObject({ code: "23514", constraint: "stock_never_below_zero" });
    // The message names only the product's id: no names, no other data.
    expect(error.message).toBe(`Stock of product ${productId} would go below zero (to -1).`);
    expect(await onHand(productId)).toBe(0);
  });

  it("damage, own use and returns to the supplier are held to the same rule", async () => {
    for (const kind of ["damage", "own_use", "return_to_supplier", "count_adjust"]) {
      const error = await db.refused("INSERT INTO stock_movements (org_id, product_id, qty_change, kind, created_by) VALUES ($1, $2, -11, $3, 'u')", [ORG, productId, kind]);
      expect(error.constraint, kind).toBe("stock_never_below_zero");
    }
  });

  it("a many-line statement with ONE bad line writes nothing at all", async () => {
    const before = (await db.one("SELECT count(*)::int AS n FROM stock_movements")).n;
    const error = await db.refused(
      "INSERT INTO stock_movements (org_id, product_id, qty_change, kind, created_by) VALUES ($1, $2, -3, 'sale', 'u'), ($1, $3, -9, 'sale', 'u'), ($1, $2, -2, 'sale', 'u')",
      [ORG, productId, otherId],
    );
    expect(error.constraint).toBe("stock_never_below_zero");
    expect((await db.one("SELECT count(*)::int AS n FROM stock_movements")).n).toBe(before);
    expect([await onHand(productId), await onHand(otherId)]).toEqual([10, 5]);
  });

  it("lines of the same product in one statement are added up before checking", async () => {
    // 6 + 6 = 12 > 10: each line alone would fit, together they don't.
    const error = await db.refused(
      "INSERT INTO stock_movements (org_id, product_id, qty_change, kind, created_by) VALUES ($1, $2, -6, 'sale', 'u'), ($1, $2, -6, 'sale', 'u')",
      [ORG, productId],
    );
    expect(error.constraint).toBe("stock_never_below_zero");
  });

  it("a sale can't add stock and a delivery can't remove it", async () => {
    expect((await db.refused("INSERT INTO stock_movements (org_id, product_id, qty_change, kind, created_by) VALUES ($1, $2, 5, 'sale', 'u')", [ORG, productId])).constraint).toBe("direction_matches_kind");
    expect((await db.refused("INSERT INTO stock_movements (org_id, product_id, qty_change, kind, created_by) VALUES ($1, $2, -5, 'receipt', 'u')", [ORG, productId])).constraint).toBe("direction_matches_kind");
    expect((await db.refused("INSERT INTO stock_movements (org_id, product_id, qty_change, kind, created_by) VALUES ($1, $2, 0, 'count_adjust', 'u')", [ORG, productId])).code).toBe("23514");
  });

  it("history can't be changed or removed by the app", async () => {
    expect((await db.refused("UPDATE stock_movements SET qty_change = 100")).code).toBe("42501"); // permission denied
    expect((await db.refused("DELETE FROM stock_movements")).code).toBe("42501");
  });

  it("the trigger works for the app although the app can't call its function directly", async () => {
    expect((await db.one("SELECT has_function_privilege('app_connector', 'stock_never_below_zero()', 'EXECUTE') AS ok")).ok).toBe(false);
    await move(productId, -1, "sale"); // the trigger ran (it checked this sale) as app_connector
    expect(await onHand(productId)).toBe(9);
  });

  it("a shelf count keeps what the register said and what the shelf had", async () => {
    const count = await db.one("INSERT INTO stock_counts (org_id, counted_by) VALUES ($1, 'u') RETURNING id", [ORG]);
    await db.sql("INSERT INTO stock_count_lines (org_id, count_id, product_id, expected, counted) VALUES ($1, $2, $3, 10, 7)", [ORG, count.id, productId]);
    await db.sql("INSERT INTO stock_movements (org_id, product_id, qty_change, kind, reference, created_by) VALUES ($1, $2, -3, 'count_adjust', $3, 'u')", [ORG, productId, `count-${count.id}`]);
    expect(await onHand(productId)).toBe(7);
    expect((await db.refused("INSERT INTO stock_count_lines (org_id, count_id, product_id, expected, counted) VALUES ($1, $2, $3, 10, -1)", [ORG, count.id, otherId])).code).toBe("23514");
  });
});

describe("two people at the same moment (real commits, two connections)", () => {
  const org = uniqueCompany("race");
  let id: number;
  const one = connect();
  const two = connect();
  const begin = async (c: ReturnType<typeof connect>) => {
    await c.client.query("BEGIN");
    await c.asConnector();
    await c.setCompany(org);
  };
  const sell = (c: ReturnType<typeof connect>, qty: number) =>
    c.client.query("INSERT INTO stock_movements (org_id, product_id, qty_change, kind, created_by) VALUES ($1, $2, $3, 'sale', 'u')", [org, id, -qty]);
  const committedOnHand = async () => Number((await db.one("SELECT coalesce(sum(qty_change), 0) AS n FROM stock_movements WHERE org_id = $1", [org])).n);

  beforeAll(async () => {
    await Promise.all([one.client.connect(), two.client.connect()]);
    id = Number((await db.one("INSERT INTO products (org_id, sku, name, category, unit) VALUES ($1, 'OIL-5L', 'Cooking Oil 5 L', 'Oil', 'piece') RETURNING id", [org])).id);
  });
  beforeEach(async () => {
    await db.sql("DELETE FROM stock_movements WHERE org_id = $1", [org]);
    await db.sql("INSERT INTO stock_movements (org_id, product_id, qty_change, kind, created_by) VALUES ($1, $2, 10, 'opening', 'u')", [org, id]);
  });
  afterAll(async () => {
    await removeCompanies(db.sql, [org]);
    await Promise.all([one.client.end(), two.client.end()]);
  });

  it("the second sale WAITS for the first, then sees it and is refused: 10 - 8 - 8 never happens", async () => {
    await begin(one);
    await begin(two);
    await sell(one, 8); // holds the product's lock until it commits

    let settled = false;
    const second = sell(two, 8).then(
      () => ({ ok: true as const }),
      (error: { code?: string; constraint?: string }) => ({ ok: false as const, error }),
    ).finally(() => {
      settled = true;
    });
    await new Promise((r) => setTimeout(r, 300));
    expect(settled, "the second sale should be waiting for the first transaction").toBe(false);

    await one.client.query("COMMIT");
    const result = await second;
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toMatchObject({ code: "23514", constraint: "stock_never_below_zero" });
    await two.client.query("ROLLBACK");
    expect(await committedOnHand()).toBe(2);
  });

  it("started together, exactly one of two 6-unit sales from 10 goes through", async () => {
    await Promise.all([begin(one), begin(two)]);
    const outcomes = await Promise.all(
      [one, two].map(async (c) => {
        try {
          await sell(c, 6);
          await c.client.query("COMMIT");
          return "sold";
        } catch (error) {
          await c.client.query("ROLLBACK");
          // A deadlock (40P01) would show here as its code instead of the rule.
          const e = error as { constraint?: string; code?: string };
          return e.constraint ?? e.code;
        }
      }),
    );
    expect(outcomes.sort()).toEqual(["sold", "stock_never_below_zero"]);
    expect(await committedOnHand()).toBe(4);
  });

  it("the company setting ends at COMMIT: the next transaction on the same connection sees nothing", async () => {
    await begin(one);
    expect((await one.one("SELECT count(*)::int AS n FROM products")).n).toBe(1);
    await one.client.query("COMMIT");
    // Same connection, next "request", which forgets to set a company:
    await one.client.query("BEGIN");
    await one.asConnector();
    expect((await one.one("SELECT coalesce(current_setting('app.tenant_id', true), '') AS t")).t).toBe("");
    expect((await one.one("SELECT count(*)::int AS n FROM products")).n).toBe(0);
    await one.client.query("ROLLBACK");
  });
});
