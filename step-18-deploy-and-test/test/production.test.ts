// Step 06's Worker tests: the forTenant transaction, the new tools, their
// validation, and what reaches the logs. The database is the recording fake
// (test/fake-db.ts) behind the REAL forTenant from src/db.ts.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { encodeCursor } from "../src/orders";
import { fake } from "./fake-db";
import { signUpAndConnect } from "./oauth";
import { fetchWorker } from "./worker";

const VERSION = "2026-07-28";
const META = {
  "io.modelcontextprotocol/protocolVersion": VERSION,
  "io.modelcontextprotocol/clientInfo": { name: "step-11-test", version: "1.0.0" },
  "io.modelcontextprotocol/clientCapabilities": {},
};

interface ToolResult {
  isError?: boolean;
  content: { type: string; text: string }[];
  // `any` on purpose: each test reads the exact shape it expects.
  structuredContent?: any;
}

let token = "";
beforeAll(async () => {
  token = (await signUpAndConnect("prod@example.com", "Prod Tester")).token;
});
beforeEach(() => fake.reset());
afterEach(() => vi.restoreAllMocks());

async function tool(name: string, args: Record<string, unknown> = {}): Promise<ToolResult> {
  const res = await fetchWorker("https://example.com/mcp", {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": VERSION,
      "mcp-method": "tools/call",
      "mcp-name": name,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args, _meta: META } }),
  });
  expect(res.status).toBe(200);
  return ((await res.json()) as { result: ToolResult }).result;
}

// The company the server set for this caller (from the verified token).
const companySet = () => fake.calls.find((c) => c.text.includes("set_config("))?.params[0];

describe("forTenant: one transaction per tool call, company set for that transaction only", () => {
  it("runs BEGIN, set_config(company, true) with a time limit, the queries, then COMMIT, on one connection", async () => {
    await tool("list_orders", {});
    const calls = fake.lastTransaction();
    const texts = calls.map((c) => c.text);
    expect(texts[0]).toBe("BEGIN");
    expect(texts[1]).toBe("SELECT set_config('app.tenant_id', $1, true), set_config('statement_timeout', $2, true), set_config('hnsw.iterative_scan', 'relaxed_order', true)");
    expect(calls[1]?.params).toEqual([expect.any(String), "3000"]);
    expect(texts.at(-1)).toBe("COMMIT");
    // Two connections: the router's tier lookup, then the tool's one transaction.
    expect(fake.opened).toBe(2);
    expect(fake.released).toBe(2);
  });

  it("sets the SAME company as $1 of every query, and it is the token's company", async () => {
    await tool("get_sales_summary", { group_by: "product" });
    const org = companySet();
    expect(org).toBeTruthy();
    for (const q of fake.toolQueries()) expect(q.params[0], q.text).toBe(org);
  });

  it("rolls back and still gives the connection back when a query fails", async () => {
    fake.respond = () => {
      throw new Error("boom");
    };
    const result = await tool("list_orders", {});
    expect(result.isError).toBe(true);
    const calls = fake.lastTransaction();
    expect(calls.at(-1)?.text).toBe("ROLLBACK");
    expect(calls.some((c) => c.text === "COMMIT")).toBe(false);
    expect(fake.released).toBe(2); // the router's lookup and the failed tool call
  });

  it("turns a query timeout into a clear 'try again' message", async () => {
    fake.respond = () => {
      throw Object.assign(new Error("canceling statement due to statement timeout"), { code: "57014" });
    };
    const result = await tool("list_orders", {});
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("did not answer in time");
  });
});

describe("logs (lesson 19.10, gap 6)", () => {
  it("log one line per call with company, request, database, tool, outcome and time, never rows, SQL or error text", async () => {
    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...args) => void lines.push(args.join(" ")));
    vi.spyOn(console, "error").mockImplementation((...args) => void lines.push(args.join(" ")));
    fake.respond = (text) => {
      if (text.includes("FROM customers")) throw new Error('duplicate key: Key (org_id, email)=(x, secret@rival.example)');
      return [{ order_id: "SO-0001", order_date: "2026-01-01", customer_id: 1, customer: "Secret Customer Ltd", lines: 1, total: 10 }];
    };
    await tool("list_orders", {});
    await tool("find_customers_and_products", { text: "rice" });
    const logged = lines.join("\n");
    expect(lines.length).toBe(2);
    expect(JSON.parse(lines[0]!)).toMatchObject({ tool: "list_orders", outcome: "ok", tenant: expect.stringMatching(/^org:./), requestId: expect.any(String), db: "shared", ms: expect.any(Number) });
    expect(JSON.parse(lines[1]!)).toMatchObject({ tool: "find_customers_and_products", outcome: "error", errorType: "db_unavailable" });
    expect(logged).not.toContain("Secret Customer");
    expect(logged).not.toContain("secret@rival");
    expect(logged).not.toMatch(/SELECT|FROM/);
  });
});

describe("list_orders", () => {
  const ROW = { order_id: "SO-0209", order_date: "2026-11-30", customer_id: 4, customer: "City Mart", lines: 2, total: 1500.5 };

  it("returns a page and a next_cursor when there is one more row than the limit", async () => {
    fake.respond = (text) =>
      text.includes("LIMIT $8")
        ? [ROW, { ...ROW, order_id: "SO-0208" }, { ...ROW, order_id: "SO-0207", order_date: "2026-11-29" }]
        : [];
    const result = await tool("list_orders", { limit: 2 });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent.orders).toHaveLength(2);
    expect(result.structuredContent.next_cursor).toEqual(expect.any(String));
    expect(result.structuredContent.page_total).toBe(3001);
    // It asked for limit + 1 rows, with no cursor yet.
    const q = fake.toolQueries()[0]!;
    expect(q.params.slice(1)).toEqual(["1900-01-01", "9999-12-31", null, null, null, null, 3]);
  });

  it("prints the cursor in the text too, for clients that show the model only the text", async () => {
    fake.respond = (text) => (text.includes("LIMIT $8") ? [ROW, { ...ROW, order_id: "SO-0208" }] : []);
    const result = await tool("list_orders", { limit: 1 });
    const cursor = result.structuredContent.next_cursor as string;
    expect(cursor).toEqual(expect.any(String));
    expect(result.content[0]?.text).toContain(`cursor = "${cursor}"`);
  });

  it("continues after the cursor's row, with the same filters", async () => {
    const filters = { from: "2026-01-01", to: "2026-06-30", customerId: 4, productId: undefined };
    const cursor = encodeCursor({ order_date: "2026-03-10", order_id: "SO-0100" }, filters);
    await tool("list_orders", { from: "2026-01-01", to: "2026-06-30", customer_id: 4, cursor });
    expect(fake.toolQueries()[0]?.params.slice(1)).toEqual(["2026-01-01", "2026-06-30", 4, null, "2026-03-10", "SO-0100", 21]);
  });

  it("says this is the last page when there is no extra row", async () => {
    fake.respond = (text) => (text.includes("LIMIT $8") ? [ROW] : []);
    const result = await tool("list_orders", {});
    expect(result.structuredContent.next_cursor).toBeNull();
    expect(result.content[0]?.text).toContain("last page");
  });

  it("refuses a cursor that was edited by hand or made for other filters, before any query runs", async () => {
    const otherFilters = encodeCursor({ order_date: "2026-03-10", order_id: "SO-0100" }, { customerId: 9 });
    for (const cursor of ["not-a-cursor", otherFilters, btoa(JSON.stringify({ d: "2026-01-01", id: "x' OR 1=1 --", f: "abc" }))]) {
      fake.reset();
      const result = await tool("list_orders", { cursor });
      expect(result.isError, cursor).toBe(true);
      expect(result.content[0]?.text).toContain("without a cursor");
      expect(fake.toolQueries()).toEqual([]);
    }
  });

  it("rejects bad dates, a limit over 50 and from > to", async () => {
    for (const args of [{ from: "March" }, { to: "2026-13-01" }, { limit: 500 }, { limit: 0 }]) {
      const result = await tool("list_orders", args);
      expect(result.isError, JSON.stringify(args)).toBe(true);
    }
    const swapped = await tool("list_orders", { from: "2026-06-01", to: "2026-01-01" });
    expect(swapped.content[0]?.text).toContain("after 'to'");
  });
});

describe("get_sales_summary", () => {
  it("returns the top groups, one 'everything else' row and a total that adds up", async () => {
    fake.respond = (text) => {
      if (text.includes("AS label"))
        return [
          { label: "Sella Rice 5kg", id: 3, orders: 50, units: 200, revenue: 330000, groups: 5 },
          { label: "Black Tea 950g", id: 7, orders: 40, units: 100, revenue: 145000, groups: 5 },
        ];
      if (text.includes("coalesce(")) return [{ orders: 209, units: 900, revenue: 1000000 }];
      return [];
    };
    const result = await tool("get_sales_summary", { group_by: "product", period: "all_time", top: 2 });
    expect(result.isError).toBeFalsy();
    const rows = result.structuredContent.rows as { label: string; units: number; revenue: number; orders: number | null }[];
    expect(rows).toHaveLength(3);
    expect(rows[2]).toEqual({ label: "everything else (3 more products)", id: null, orders: null, units: 600, revenue: 525000 });
    expect(rows.reduce((s, r) => s + r.revenue, 0)).toBe(result.structuredContent.totals.revenue);
    expect(fake.toolQueries()[0]?.params).toEqual([companySet(), "1900-01-01", "9999-01-01", 2]);
  });

  it("puts months back in calendar order", async () => {
    fake.respond = (text) =>
      text.includes("AS label")
        ? [
            { label: "2026-11", id: null, orders: 1, units: 1, revenue: 1, groups: 2 },
            { label: "2026-10", id: null, orders: 1, units: 1, revenue: 1, groups: 2 },
          ]
        : [{ orders: 2, units: 2, revenue: 2 }];
    const result = await tool("get_sales_summary", { group_by: "month" });
    expect(result.structuredContent.rows.map((r: { label: string }) => r.label)).toEqual(["2026-10", "2026-11"]);
  });

  it("rejects an unknown grouping and top above 25", async () => {
    for (const args of [{ group_by: "region" }, { group_by: "product", top: 100 }]) {
      expect((await tool("get_sales_summary", args)).isError, JSON.stringify(args)).toBe(true);
    }
  });
});

describe("find_customers_and_products", () => {
  it("treats % and _ in the text as plain characters", async () => {
    await tool("find_customers_and_products", { text: "50%_off" });
    expect(fake.toolQueries()[0]?.params[1]).toBe("%50\\%\\_off%");
  });

  it("needs at least 2 characters", async () => {
    expect((await tool("find_customers_and_products", { text: "a" })).isError).toBe(true);
  });
});

describe("create_order", () => {
  // A small, believable database for one company: customer 4, products 1 and 2.
  function catalog() {
    fake.respond = (text, params) => {
      if (text.includes("FROM customers WHERE")) return params[1] === 4 ? [{ id: 4, name: "City Mart" }] : [];
      if (text.includes("SELECT product_id::int AS id, name FROM products"))
        return (params[1] as number[])
          .filter((id) => id === 1 || id === 2)
          .map((id) => ({ id, name: id === 1 ? "Sella Rice 5kg" : "Nimko Mix 400g" }));
      if (text.includes("RETURNING next_no")) return [{ n: 210 }];
      if (text.includes("INSERT INTO order_items"))
        return (params[2] as number[]).map((product_id, i) => ({
          line_no: i + 1,
          product_id,
          quantity: (params[3] as number[])[i],
          unit_price: product_id === 1 ? 1650 : 260,
        }));
      return [];
    };
  }

  it("writes the order and its lines in ONE transaction and returns the new order", async () => {
    catalog();
    const result = await tool("create_order", { customer_id: 4, lines: [{ product_id: 1, quantity: 2 }, { product_id: 2, quantity: 5 }] });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      order_id: "SO-0210",
      customer: "City Mart",
      total: 4600,
      currency: "PKR",
      lines: [
        { line_no: 1, product: "Sella Rice 5kg", quantity: 2, unit_price: 1650, line_total: 3300 },
        { line_no: 2, product: "Nimko Mix 400g", quantity: 5, unit_price: 260, line_total: 1300 },
      ],
    });
    const texts = fake.lastTransaction().map((c) => c.text);
    expect(texts.filter((t) => t === "BEGIN")).toHaveLength(1);
    expect(texts.some((t) => t.includes("INSERT INTO orders"))).toBe(true);
    expect(texts.at(-1)).toBe("COMMIT");
    // The order row records WHO created it: the signed-in user, never an argument.
    const insert = fake.calls.find((c) => c.text.includes("INSERT INTO orders"))!;
    expect(insert.params[4]).toEqual(expect.any(String));
  });

  it("answers a missing customer exactly like another company's customer, and writes nothing", async () => {
    catalog();
    const a = await tool("create_order", { customer_id: 999, lines: [{ product_id: 1, quantity: 1 }] });
    expect(a.isError).toBe(true);
    expect(a.content[0]?.text).toBe(
      "No customer with id 999 in your company. Look it up with find_customers_and_products and try again.",
    );
    expect(fake.calls.some((c) => c.text.includes("INSERT"))).toBe(false);
    expect(fake.calls.at(-1)?.text).toBe("ROLLBACK");
  });

  it("refuses an unknown product before taking an order number", async () => {
    catalog();
    const result = await tool("create_order", { customer_id: 4, lines: [{ product_id: 1, quantity: 1 }, { product_id: 77, quantity: 1 }] });
    expect(result.content[0]?.text).toContain("No product with id 77");
    expect(fake.calls.some((c) => c.text.includes("order_counters"))).toBe(false);
  });

  it("rejects bad input before any SQL runs: no lines, quantity 0, a repeated product, a future date", async () => {
    for (const args of [
      { customer_id: 4, lines: [] },
      { customer_id: 4, lines: [{ product_id: 1, quantity: 0 }] },
      { customer_id: 4, lines: [{ product_id: 1, quantity: 1 }, { product_id: 1, quantity: 2 }] },
      { customer_id: -1, lines: [{ product_id: 1, quantity: 1 }] },
      { customer_id: 4, lines: [{ product_id: 1, quantity: 1 }], order_date: "2999-01-01" },
    ]) {
      fake.reset();
      const result = await tool("create_order", args);
      expect(result.isError, JSON.stringify(args)).toBe(true);
      expect(fake.toolQueries(), JSON.stringify(args)).toEqual([]);
    }
  });
});
