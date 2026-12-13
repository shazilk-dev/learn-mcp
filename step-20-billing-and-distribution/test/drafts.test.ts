// Step 11 through the whole Worker: real sign-in and tokens, the real
// Durable Object, and the recording fake database (test/fake-db.ts).
import { saidYes } from "./confirm-helper";
import { beforeEach, describe, expect, it } from "vitest";
import { WRITE_LIMIT } from "../src/user-state";
import { fake } from "./fake-db";
import { signUpAndConnect } from "./oauth";
import { fetchWorker } from "./worker";

const VERSION = "2026-07-28";
const META = {
  "io.modelcontextprotocol/protocolVersion": VERSION,
  "io.modelcontextprotocol/clientInfo": { name: "step-11-drafts-test", version: "1.0.0" },
  "io.modelcontextprotocol/clientCapabilities": {},
};

interface ToolResult {
  isError?: boolean;
  content: { type: string; text: string }[];
  // `any` on purpose: each test reads the exact shape it expects.
  structuredContent?: any;
}

// A new signed-up person (with their own company) for each test.
let people = 0;
const newUser = async () => (await signUpAndConnect(`draft${++people}@example.com`, `Draft ${people}`)).token;

async function rpc(token: string, method: string, params: Record<string, unknown>, name?: string) {
  const res = await fetchWorker("https://example.com/mcp", {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": VERSION,
      "mcp-method": method,
      ...(name ? { "mcp-name": name } : {}),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: { ...params, _meta: META } }),
  });
  expect(res.status).toBe(200);
  return ((await res.json()) as { result: any }).result;
}
const tool = (token: string, name: string, args: Record<string, unknown> = {}): Promise<ToolResult> =>
  saidYes((a) => rpc(token, "tools/call", { name, arguments: a }, name), args);
// One call, no automatic "yes": the first call of a destructive tool only asks.
const rawTool = (token: string, name: string, args: Record<string, unknown> = {}): Promise<ToolResult> =>
  rpc(token, "tools/call", { name, arguments: args }, name);
const text = (r: ToolResult) => r.content[0]?.text ?? "";

// A small shop: customer 4, products 1 and 2, and an orders table that
// remembers which draft each order came from.
let orders: { order_id: string; draft_id: string | null; lines: { product_id: number; quantity: number }[] }[] = [];
let failAfterInsert = false;
const NAMES: Record<number, string> = { 1: "Sella Rice 5kg", 2: "Nimko Mix 400g" };
const PRICES: Record<number, number> = { 1: 1650, 2: 260 };

function shop() {
  orders = [];
  failAfterInsert = false;
  fake.reset();
  fake.respond = (sql, params) => {
    if (sql.includes("FROM customers WHERE")) return params[1] === 4 ? [{ id: 4, name: "City Mart" }] : [];
    if (sql.includes("list_price::float8 AS list_price"))
      return (params[1] as number[]).filter((id) => NAMES[id]).map((id) => ({ id, name: NAMES[id], list_price: PRICES[id] }));
    if (sql.includes("SELECT product_id::int AS id, name FROM products"))
      return (params[1] as number[]).filter((id) => NAMES[id]).map((id) => ({ id, name: NAMES[id] }));
    if (sql.includes("AND draft_id = $2")) return orders.filter((o) => o.draft_id === params[1]);
    if (sql.includes("RETURNING next_no")) return [{ n: 210 + orders.length }];
    if (sql.includes("INSERT INTO orders")) {
      orders.push({ order_id: params[1] as string, draft_id: params[5] as string | null, lines: [] });
      return [];
    }
    if (sql.includes("INSERT INTO order_items")) {
      const ids = params[2] as number[];
      const quantities = params[3] as number[];
      orders.at(-1)!.lines = ids.map((product_id, i) => ({ product_id, quantity: quantities[i]! }));
      if (failAfterInsert) throw new Error("connection lost");
      return ids.map((product_id, i) => ({ line_no: i + 1, product_id, quantity: quantities[i], unit_price: PRICES[product_id] }));
    }
    if (sql.includes("WHERE o.org_id = $1 AND o.order_id = $2")) {
      const order = orders.find((o) => o.order_id === params[1]);
      return (order?.lines ?? []).map((l, i) => ({
        order_id: order!.order_id, order_date: "2026-12-08", customer_id: 4, customer: "City Mart",
        line_no: i + 1, product_id: l.product_id, product: NAMES[l.product_id], quantity: l.quantity, unit_price: PRICES[l.product_id],
      }));
    }
    return [];
  };
}
beforeEach(shop);

const inserts = () => fake.calls.filter((c) => c.text.includes("INSERT INTO orders")).length;

describe("a draft order over several calls", () => {
  it("builds it step by step, shows it, submits it once and empties it", async () => {
    const me = await newUser();
    await tool(me, "add_to_draft", { customer_id: 4 });
    await tool(me, "add_to_draft", { lines: [{ product_id: 1, quantity: 2 }] });
    const added = await tool(me, "add_to_draft", { lines: [{ product_id: 2, quantity: 5 }] });
    expect(added.structuredContent).toMatchObject({ customer: "City Mart", total: 4600, currency: "PKR", ready: true, submitting: false });
    expect(inserts()).toBe(0); // nothing is an order yet

    const view = await tool(me, "view_draft");
    expect(view.structuredContent.lines).toHaveLength(2);
    expect(text(view)).toContain("not saved as an order");

    const done = await tool(me, "submit_draft");
    expect(done.isError).toBeFalsy();
    expect(done.structuredContent).toMatchObject({ order_id: "SO-0210", total: 4600, already_saved: false });
    expect(inserts()).toBe(1);
    expect((await tool(me, "view_draft")).structuredContent).toMatchObject({ lines: [], ready: false, last_order_id: "SO-0210" });

    // Asking again does not create anything and says where it went.
    const again = await tool(me, "submit_draft");
    expect(again.isError).toBe(true);
    expect(text(again)).toContain("SO-0210");
    expect(inserts()).toBe(1);
  });

  it("keeps the draft when the order was refused, and lets the user change it", async () => {
    const me = await newUser();
    await tool(me, "add_to_draft", { customer_id: 4, lines: [{ product_id: 1, quantity: 1 }] });
    fake.settings = () => [{ currency: "PKR", fiscal_year_start_month: 7, sales_threshold: 0, daily_order_limit: 1 }];
    const answer = fake.respond;
    fake.respond = (sql, params, db) => (sql.includes("count(*)::int AS n") ? [{ n: 1 }] : answer(sql, params, db));
    const refused = await tool(me, "submit_draft");
    expect(refused.isError).toBe(true);
    expect(text(refused)).toContain("limit of 1");
    expect(text(refused)).toContain("draft was kept");
    expect((await tool(me, "add_to_draft", { lines: [{ product_id: 2, quantity: 1 }] })).isError).toBeFalsy();
  });

  it("after a lost connection, seals the draft and a retry finds the saved order instead of making a second", async () => {
    const me = await newUser();
    await tool(me, "add_to_draft", { customer_id: 4, lines: [{ product_id: 1, quantity: 2 }] });
    failAfterInsert = true; // the order is written, then the answer is lost
    const lost = await tool(me, "submit_draft");
    expect(lost.isError).toBe(true);
    expect(text(lost)).toContain("Call submit_draft again");
    expect((await tool(me, "view_draft")).structuredContent.submitting).toBe(true);
    expect(text(await tool(me, "add_to_draft", { lines: [{ product_id: 2, quantity: 1 }] }))).toContain("being submitted");

    const retry = await tool(me, "submit_draft");
    expect(retry.structuredContent).toMatchObject({ order_id: "SO-0210", already_saved: true, total: 3300 });
    expect(inserts()).toBe(1);
  });

  it("takes the lock for the draft before looking for its order", async () => {
    const me = await newUser();
    await tool(me, "add_to_draft", { customer_id: 4, lines: [{ product_id: 1, quantity: 1 }] });
    fake.calls = [];
    await tool(me, "submit_draft");
    const texts = fake.lastTransaction().map((c) => c.text);
    const lock = texts.findIndex((t) => t.includes("pg_advisory_xact_lock"));
    const look = texts.findIndex((t) => t.includes("AND draft_id = $2"));
    expect(lock).toBeGreaterThan(-1);
    expect(look).toBeGreaterThan(lock);
  });

  it("refuses ids that are not this company's, and puts nothing in the draft", async () => {
    const me = await newUser();
    for (const args of [{ customer_id: 999 }, { lines: [{ product_id: 1, quantity: 1 }, { product_id: 77, quantity: 1 }] }]) {
      const result = await tool(me, "add_to_draft", args);
      expect(result.isError).toBe(true);
      expect(text(result)).toContain("in your company");
    }
    expect((await tool(me, "view_draft")).structuredContent.lines).toEqual([]);
  });

  it("removes one product, then clears everything", async () => {
    const me = await newUser();
    await tool(me, "add_to_draft", { customer_id: 4, lines: [{ product_id: 1, quantity: 1 }, { product_id: 2, quantity: 1 }] });
    expect((await tool(me, "clear_draft", { product_id: 1 })).structuredContent.lines).toHaveLength(1);
    const cleared = await tool(me, "clear_draft");
    expect(cleared.structuredContent).toMatchObject({ lines: [], ready: false });
    expect(text(cleared)).toContain("Draft cleared");
  });

  it("rejects an empty add and a quantity of 0 before anything happens", async () => {
    const me = await newUser();
    for (const args of [{}, { lines: [] }, { lines: [{ product_id: 1, quantity: 0 }] }]) {
      expect((await tool(me, "add_to_draft", args)).isError, JSON.stringify(args)).toBe(true);
    }
    expect(fake.toolQueries()).toEqual([]);
  });

  it("never shows one person's draft to another", async () => {
    const ali = await newUser();
    const sara = await newUser();
    await tool(ali, "add_to_draft", { customer_id: 4, lines: [{ product_id: 1, quantity: 9 }] });
    expect((await tool(sara, "view_draft")).structuredContent.lines).toEqual([]);
    expect(text(await tool(sara, "submit_draft"))).toContain("no draft");
  });
});

describe("the rate limit on write tools", () => {
  it("refuses EVERY write tool after the limit, with nothing changed; reading still works", async () => {
    const me = await newUser();
    // 25 calls at the same moment: exactly the limit gets through. (Each is only the
    // first, asking call of clear_draft: even a question takes a slot, so asking over
    // and over can't be used to hammer the tool.)
    const burst = await Promise.all(Array.from({ length: WRITE_LIMIT + 5 }, () => rawTool(me, "clear_draft")));
    expect(burst.filter((r) => !r.isError)).toHaveLength(WRITE_LIMIT);
    const refused = burst.find((r) => r.isError)!;
    expect(text(refused)).toMatch(/Rate limit reached.*Try again in \d+ seconds?; retrying sooner will fail again/);

    const { tools } = await rpc(me, "tools/list", {});
    const writes = (tools as { name: string; annotations: { readOnlyHint: boolean } }[]).filter((t) => !t.annotations.readOnlyHint).map((t) => t.name);
    // A valid call for each write tool. A new write tool must be added here.
    const args: Record<string, Record<string, unknown>> = {
      add_policy_document: { documentId: "discounts", text: "1. No discount above 10 percent." },
      add_to_draft: { customer_id: 4 },
      upgrade_plan: { plan: "pro" },
      approve_report: { report_id: "7f0e7a52-8d0a-4c55-9a43-6f1b0c2d3e4f" },
      bulk_import_orders: { csv: "customer,product,quantity,order_date\nCity Mart,Sella Rice 5kg,1,2026-01-05" },
      cancel_report: { report_id: "7f0e7a52-8d0a-4c55-9a43-6f1b0c2d3e4f" },
      clear_draft: {},
      confirm_report_size: { report_id: "7f0e7a52-8d0a-4c55-9a43-6f1b0c2d3e4f", run: true },
      create_order: { customer_id: 4, lines: [{ product_id: 1, quantity: 1 }] },
      generate_sales_report: {},
      invite_member: { email: "new@example.com" },
      remove_member: { email: "old@example.com" },
      start_sales_report: { year: 2026 },
      submit_draft: {},
      update_company_playbook: { monthly_order_target: 5 },
      update_company_settings: { currency: "USD" },
    };
    expect(writes.sort()).toEqual(Object.keys(args).sort());
    fake.calls = [];
    for (const name of writes) {
      const result = await tool(me, name, args[name]);
      expect(result.isError, name).toBe(true);
      expect(text(result), name).toContain("Rate limit reached");
    }
    expect(fake.toolQueries()).toEqual([]); // the database was never asked

    expect((await tool(me, "view_draft")).isError).toBeFalsy();
    // Someone else is not affected.
    expect((await tool(await newUser(), "clear_draft")).isError).toBeFalsy();
  });
});
