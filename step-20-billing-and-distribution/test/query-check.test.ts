/// <reference types="vite/client" />
// THE QUERY CHECK (book lessons 19.9 and 19.12).
//
// Row-level security is the database's guard. This file guards the OTHER
// layer, our own code, because some bugs are invisible to a test that only
// looks at rows: a query that forgets `org_id = $1` leaks nothing while the
// policies are in place, so the data matrix stays green. It only shows up the
// day a policy is dropped by mistake. This check catches it the day it is
// written.
//
//   1. Every tool is called with every option (and the order resource is read), and EVERY query it runs that
//      touches a company table must filter on `org_id = $1` (or, for an
//      INSERT, write `$1` into org_id), with $1 = the caller's company.
//      And each of those queries must run INSIDE a transaction that already
//      set the company (after BEGIN and set_config, before COMMIT/ROLLBACK).
//   2. Only src/db.ts may call set_config, and only with `true`.
//   3. Only src/db.ts may talk to a connection directly (.query( on a client).
import { beforeAll, describe, expect, it } from "vitest";
import { COMPARISON_NAMES, QUESTION_NAMES } from "../src/sales";
import { GROUPINGS } from "../src/orders";
import { fake } from "./fake-db";
import { TOUCHES_COMPANY_TABLE, outsideTransaction, queryProblems } from "./query-rules";
import { signUpAndConnect } from "./oauth";
import { fetchWorker } from "./worker";

const VERSION = "2026-07-28";
let token = "";
beforeAll(async () => {
  token = (await signUpAndConnect("querycheck@example.com", "Query Check")).token;
});

async function request(method: string, params: Record<string, unknown>, name: string) {
  const res = await fetchWorker("https://example.com/mcp", {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": VERSION,
      "mcp-method": method,
      "mcp-name": name,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method,
      params: {
        ...params,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": VERSION,
          "io.modelcontextprotocol/clientInfo": { name: "query-check", version: "1.0.0" },
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    }),
  });
  await res.text();
}
const tool = (name: string, args: Record<string, unknown>) => request("tools/call", { name, arguments: args }, name);

// Every tool, every question, topic and grouping, and create_order all the way
// to its INSERTs (the fake answers just enough for it to get there).
const EVERY_CALL: Array<[string, Record<string, unknown>]> = [
  ["describe_schema", {}],
  ...QUESTION_NAMES.map((q): [string, Record<string, unknown>] => ["answer_business_question", { question: q }]),
  ...COMPARISON_NAMES.map((t): [string, Record<string, unknown>] => ["compare_designs", { topic: t }]),
  ...GROUPINGS.map((g): [string, Record<string, unknown>] => ["get_sales_summary", { group_by: g }]),
  ["list_orders", { customer_id: 1, product_id: 2, from: "2026-01-01", to: "2026-12-31" }],
  ["get_order", { order_number: "SO-0002" }],
  ["find_customers_and_products", { text: "rice" }],
  ["create_order", { customer_id: 1, lines: [{ product_id: 2, quantity: 3 }] }],
  ["get_company_settings", {}],
  ["update_company_settings", { currency: "USD" }],
  ["get_company_playbook", {}],
  ["update_company_playbook", { monthly_order_target: 5 }],
  ["add_to_draft", { customer_id: 1, lines: [{ product_id: 2, quantity: 3 }] }],
  ["view_draft", {}],
  ["submit_draft", {}],
  ["bulk_import_orders", { csv: "customer,product,quantity,order_date\nC,P,1,2026-01-05" }],
  ["get_import_status", {}],
  ["start_sales_report", { year: 2026 }],
  ["get_report_status", {}],
  // Step 19: every view of the dashboard (six at a time).
  ["show_dashboard", { views: ["kpis", "revenue_trend", "top_products", "top_customers", "recent_orders", "forecast"] }],
  ["show_dashboard", { views: ["draft_order", "import_status", "report_status"] }],
  ["approve_report", { report_id: "7f0e7a52-8d0a-4c55-9a43-6f1b0c2d3e4f" }],
];

function answerJustEnough(text: string, params: unknown[]) {
  if (text.includes("AS has")) return [{ has: false }];
  if (text.includes("FROM customers WHERE")) return [{ id: 1, name: "C" }];
  if (text.includes("SELECT product_id::int AS id, name FROM products")) return [{ id: 2, name: "P" }];
  if (text.includes("RETURNING next_no")) return [{ n: 1 }];
  if (text.includes("INSERT INTO order_items")) return [{ line_no: 1, product_id: 2, quantity: 3, unit_price: 1 }];
  void params;
  return [];
}

describe("the query check", () => {
  it("every query that touches a company table filters on org_id = $1, and $1 is the caller's company", async () => {
    fake.reset();
    fake.respond = answerJustEnough;
    for (const [name, args] of EVERY_CALL) await tool(name, args);
    // A resource reads company data too, so it is checked like a tool.
    const uri = "stockroom://orders/SO-0001";
    await request("resources/read", { uri }, uri);
    // The skills read company data too.
    const skill = "skill://company-playbook/SKILL.md";
    await request("skills/list", {}, "");
    await request("skills/get", { uri: skill }, skill);
    await request("resources/read", { uri: skill }, skill);
    const company = fake.calls.find((c) => c.text.includes("set_config("))?.params[0];
    expect(company).toBeTruthy();
    // Every statement except the transaction ones, including the tier and
    // settings lookups: they touch company tables too.
    const queries = fake.calls.filter((c) => !/^(BEGIN|COMMIT|ROLLBACK)$/.test(c.text) && !c.text.includes("set_config("));
    // Proof the check really looked at the writes too, not only the reads.
    expect(queries.some((q) => q.text.includes("INSERT INTO orders"))).toBe(true);
    expect(queries.some((q) => q.text.includes("INSERT INTO order_items"))).toBe(true);
    expect(queries.some((q) => q.params[1] === "SO-0001")).toBe(true); // the resource's query
    expect(queries.some((q) => q.params[1] === "SO-0002")).toBe(true); // get_order's query
    expect(queries.some((q) => q.text.includes("AND draft_id = $2"))).toBe(true); // submit_draft got to the database
    expect(queries.filter((q) => TOUCHES_COMPANY_TABLE.test(q.text)).length).toBeGreaterThan(25);
    expect(queryProblems(queries, company)).toEqual([]);
    expect(outsideTransaction(fake.calls)).toEqual([]);
  });

  it("catches a query without the company filter (the rule itself is tested too)", () => {
    const leaky = [{ text: "SELECT * FROM orders o WHERE o.order_date >= $1", params: ["2026-01-01"] }];
    expect(queryProblems(leaky, "org-a")).toHaveLength(2);
  });
});

// The source files, as text (Vite's ?raw import), to check WHERE things happen.
const sources = import.meta.glob("../src/*.ts", { query: "?raw", import: "default", eager: true }) as Record<string, string>;

describe("only db.ts touches the connection and the company setting", () => {
  it("finds the source files", () => {
    expect(Object.keys(sources)).toContain("../src/db.ts");
    expect(Object.keys(sources).length).toBeGreaterThan(8);
  });

  it("set_config appears only in db.ts, and never with `false` (which would outlive the transaction)", () => {
    for (const [file, text] of Object.entries(sources)) {
      const code = text.replace(/^\s*\/\/.*$/gm, ""); // comments may talk about it
      if (file.endsWith("/db.ts")) {
        expect(code).toMatch(/set_config\('app\.tenant_id', \$1, true\)/);
        expect(code, file).not.toMatch(/set_config\([^)]*false\)/);
      } else {
        expect(code, file).not.toContain("set_config");
      }
    }
  });

  it("no other file opens a database client or calls .query( on one", () => {
    for (const [file, text] of Object.entries(sources)) {
      if (file.endsWith("/db.ts")) continue;
      const code = text.replace(/^\s*\/\/.*$/gm, "");
      expect(code, file).not.toMatch(/from "pg"|new pg\.|\.query\(/);
    }
  });
});
