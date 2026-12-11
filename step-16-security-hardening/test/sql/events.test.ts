// Step 15 against a REAL Postgres: the event outbox written by createOrder, its
// once-per-month rule and its row-level security. Runs as app_connector, like
// the Worker. Every test runs inside BEGIN ... ROLLBACK, so nothing is left behind.
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { copyDemoData } from "../../db/seed";
import type { Query } from "../../src/db";
import { eventsAfter, INSERT_EVENT_SQL, latestSeq, NEXT_EVENT_SEQ_SQL, recentEvents } from "../../src/events";
import { importBatch, startImport } from "../../src/imports";
import { createOrder } from "../../src/orders";
import { saveSettings } from "../../src/settings";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("Set DATABASE_URL (the OWNER string of your test database; see .dev.vars.example) in .dev.vars, then run npm run db:migrate and npm run test:sql.");

const client = new pg.Client({ connectionString: url });
const query: Query = async (text, params) => (await client.query(text, params)).rows;

const A = "it-events-a";
const B = "it-events-b";
const asCompany = async (org: string) => {
  await client.query("SET LOCAL ROLE app_connector");
  await client.query("SELECT set_config('app.tenant_id', $1, true)", [org]);
};
const asOwner = () => client.query("RESET ROLE");

let customerId = 0;
let productId = 0;
let price = 0;
// An empty month, so the month's total is exactly the orders this test writes.
const MONTH_DATE = "2031-05-10";

beforeAll(() => client.connect());
afterAll(() => client.end());
beforeEach(async () => {
  await client.query("BEGIN");
  const run = async (text: string, params: unknown[]) => (await client.query(text, params)).rowCount ?? 0;
  await copyDemoData(run, A);
  await copyDemoData(run, B);
  customerId = Number((await query("SELECT customer_id::int AS id FROM customers WHERE org_id = $1 ORDER BY customer_id LIMIT 1", [A]))[0]!.id);
  const [p] = await query("SELECT product_id::int AS id, list_price::float8 AS price FROM products WHERE org_id = $1 ORDER BY product_id LIMIT 1", [A]);
  productId = Number(p!.id);
  price = Number(p!.price);
  await asCompany(A);
});
afterEach(() => client.query("ROLLBACK"));

const place = (org = A, quantity = 2, date = MONTH_DATE) => createOrder(query, org, "u1", { customerId, orderDate: date, lines: [{ productId, quantity }] });
const names = async (org = A) => (await recentEvents(query, org, null, 50)).reverse().map((e) => e.name);

describe("the outbox, on real Postgres", () => {
  it("createOrder writes order.created with the order, with the company's own event number", async () => {
    const order = await place();
    const [event] = await recentEvents(query, A, null, 5);
    expect(event).toMatchObject({ name: "order.created", seq: 1, cursor: "e1", data: { order_id: order.order_id, order_date: MONTH_DATE, total: order.total, currency: "PKR", line_count: 1 } });
    expect(event!.eventId).toMatch(/^[0-9a-f-]{36}$/);
    await place();
    expect((await recentEvents(query, A, null, 5)).map((e) => e.seq)).toEqual([2, 1]);
  });

  it("a rolled-back order takes its events with it: nothing to announce, and the event number is not used up", async () => {
    await client.query("SAVEPOINT before_order");
    await place();
    expect(await latestSeq(query, A)).toBe(1);
    await client.query("ROLLBACK TO SAVEPOINT before_order");
    expect(await latestSeq(query, A)).toBe(0);
    expect(await recentEvents(query, A, null, 5)).toEqual([]);
    expect(Number((await query("SELECT count(*)::int AS n FROM orders WHERE org_id = $1 AND order_date = $2", [A, MONTH_DATE]))[0]!.n)).toBe(0);
    // And the next order gets number 1 again: no gap.
    await place();
    expect(await latestSeq(query, A)).toBe(1);
  });

  it("an order that fails a check (unknown customer) writes no event", async () => {
    await expect(createOrder(query, A, "u1", { customerId: 987654321, orderDate: MONTH_DATE, lines: [{ productId, quantity: 1 }] })).rejects.toThrow(/No customer/);
    expect(await latestSeq(query, A)).toBe(0);
  });

  it("each company counts its own events from 1", async () => {
    await place(A);
    await place(A);
    await asOwner();
    await asCompany(B);
    const orderB = await createOrder(query, B, "u1", {
      customerId: Number((await query("SELECT customer_id::int AS id FROM customers WHERE org_id = $1 ORDER BY customer_id LIMIT 1", [B]))[0]!.id),
      orderDate: MONTH_DATE,
      lines: [{ productId: Number((await query("SELECT product_id::int AS id FROM products WHERE org_id = $1 ORDER BY product_id LIMIT 1", [B]))[0]!.id), quantity: 1 }],
    });
    expect((await recentEvents(query, B, null, 5)).map((e) => [e.seq, e.data.order_id])).toEqual([[1, orderB.order_id]]);
    expect(await latestSeq(query, B)).toBe(1);
  });

  it("eventsAfter reads in order after a cursor, by name, and a limit pages through", async () => {
    await place(A, 1);
    await place(A, 2);
    await place(A, 3);
    expect((await eventsAfter(query, A, "order.created", 0, 10)).map((e) => e.seq)).toEqual([1, 2, 3]);
    expect((await eventsAfter(query, A, "order.created", 1, 1)).map((e) => e.seq)).toEqual([2]);
    expect(await eventsAfter(query, A, "sales.threshold_reached", 0, 10)).toEqual([]);
    expect(await eventsAfter(query, A, "order.created", 3, 10)).toEqual([]);
  });
});

describe("sales.threshold_reached, on real Postgres", () => {
  const setThreshold = (amount: number) => saveSettings(query, A, "u1", { sales_threshold: amount });

  it("fires on the order that takes the month over the threshold, once, with that month's total", async () => {
    const one = Math.round(price * 2 * 100) / 100;
    await setThreshold(one + 1);
    await place(A, 2); // = one: below
    expect(await names()).toEqual(["order.created"]);
    const crossing = await place(A, 2); // 2 x one: over
    expect(await names()).toEqual(["order.created", "order.created", "sales.threshold_reached"]);
    const [reached] = await eventsAfter(query, A, "sales.threshold_reached", 0, 5);
    expect(reached!.data).toEqual({ month: "2031-05", total: Math.round(one * 2 * 100) / 100, threshold: one + 1, currency: "PKR", order_id: crossing.order_id });
    await place(A, 2); // already over: nothing new
    expect((await names()).filter((n) => n === "sales.threshold_reached")).toHaveLength(1);
  });

  it("the once-key is a database rule: the same month and threshold can never be recorded twice, and a new threshold is a new event", async () => {
    await setThreshold(1);
    await place(A, 1);
    expect((await names()).filter((n) => n === "sales.threshold_reached")).toHaveLength(1);
    const [next] = await query(NEXT_EVENT_SEQ_SQL, [A]);
    const dup = await query(INSERT_EVENT_SQL, [A, Number(next!.seq), "sales.threshold_reached", JSON.stringify({ month: "2031-05" }), "threshold:2031-05:1"]);
    expect(dup).toEqual([]); // refused quietly by the unique key
    // Raising the threshold, then crossing THAT, is a different event.
    await setThreshold(price * 3);
    await place(A, 5);
    expect((await names()).filter((n) => n === "sales.threshold_reached")).toHaveLength(2);
  });

  it("is off when the threshold is 0", async () => {
    await place(A, 50);
    expect(await names()).toEqual(["order.created"]);
  });

  it("counts only the order's own month", async () => {
    await setThreshold(price * 3);
    await place(A, 2, "2031-06-10");
    await place(A, 2, "2031-07-10"); // each month has 2 x price: never over 3 x price
    expect(await names()).toEqual(["order.created", "order.created"]);
  });
});

describe("a bulk import can cross the threshold too, on real Postgres", () => {
  const imported = async (importId: string, date: string, today = MONTH_DATE) => {
    const customer = String((await query("SELECT name FROM customers WHERE org_id = $1 AND customer_id = $2", [A, customerId]))[0]!.name);
    const product = String((await query("SELECT name FROM products WHERE org_id = $1 AND product_id = $2", [A, productId]))[0]!.name);
    await startImport(query, A, "u1", importId, `hash-${importId}`, 2);
    const row = (n: number) => ({ n, customer, product, quantity: "2", order_date: date, unit_price: "" });
    return importBatch(query, A, "u1", importId, [row(1), row(2)], async () => true, today);
  };

  it("writes one sales.threshold_reached for the current month, no order.created, and asks for a wake-up", async () => {
    await saveSettings(query, A, "u1", { sales_threshold: price * 3 });
    expect(await imported("imp-t", MONTH_DATE)).toEqual({ outcome: "written", imported: 2, failed: 0, wake: true });
    expect(await names()).toEqual(["sales.threshold_reached"]);
    const [reached] = await eventsAfter(query, A, "sales.threshold_reached", 0, 5);
    expect(reached!.data).toMatchObject({ month: "2031-05", total: Math.round(price * 4 * 100) / 100 });
    // Already over: a second import says nothing.
    expect(await imported("imp-u", MONTH_DATE)).toEqual({ outcome: "written", imported: 2, failed: 0 });
    expect(await names()).toEqual(["sales.threshold_reached"]);
  });

  it("stays quiet for old history (another month), and when the threshold is off", async () => {
    expect(await imported("imp-off", MONTH_DATE)).toEqual({ outcome: "written", imported: 2, failed: 0 });
    await saveSettings(query, A, "u1", { sales_threshold: 1 });
    expect(await imported("imp-old", "2030-01-15")).toEqual({ outcome: "written", imported: 2, failed: 0 });
    expect(await names()).toEqual([]);
  });
});

describe("row-level security on the outbox", () => {
  beforeEach(async () => {
    await place(A, 1);
  });

  it("company B sees none of A's events or counters", async () => {
    await asOwner();
    await asCompany(B);
    expect(await recentEvents(query, A, null, 10)).toEqual([]); // even asking for A's org_id
    expect(await latestSeq(query, A)).toBe(0);
    expect(await query("SELECT * FROM event_outbox", [])).toEqual([]);
    expect(await query("SELECT * FROM event_counters", [])).toEqual([]);
  });

  it("company B cannot write an event as company A, and the database says so", async () => {
    await asOwner();
    await asCompany(B);
    await client.query("SAVEPOINT s");
    await expect(query(INSERT_EVENT_SQL, [A, 99, "order.created", "{}", null])).rejects.toThrow(/row-level security/);
    await client.query("ROLLBACK TO SAVEPOINT s");
  });

  it("with no company set at all, nothing is visible", async () => {
    await asOwner();
    await client.query("SET LOCAL ROLE app_connector");
    await client.query("SELECT set_config('app.tenant_id', '', true)");
    expect(await query("SELECT * FROM event_outbox", [])).toEqual([]);
  });

  it("the Worker's role can add and read events but never change or delete one", async () => {
    for (const sql of ["UPDATE event_outbox SET name = 'order.created'", "DELETE FROM event_outbox", "TRUNCATE event_outbox"]) {
      await client.query("SAVEPOINT s");
      await expect(query(sql, []), sql).rejects.toThrow(/permission denied/);
      await client.query("ROLLBACK TO SAVEPOINT s");
    }
  });

  it("an event is small and an object: a record or a huge payload is refused by the table itself", async () => {
    for (const data of [JSON.stringify([1, 2]), JSON.stringify({ blob: "x".repeat(3000) })]) {
      await client.query("SAVEPOINT s");
      const [next] = await query(NEXT_EVENT_SEQ_SQL, [A]);
      await expect(query(INSERT_EVENT_SQL, [A, Number(next!.seq), "order.created", data, null])).rejects.toThrow(/check constraint/);
      await client.query("ROLLBACK TO SAVEPOINT s");
    }
    await client.query("SAVEPOINT s");
    const [next] = await query(NEXT_EVENT_SEQ_SQL, [A]);
    await expect(query(INSERT_EVENT_SQL, [A, Number(next!.seq), "order.deleted", "{}", null])).rejects.toThrow(/check constraint/);
    await client.query("ROLLBACK TO SAVEPOINT s");
  });
});
