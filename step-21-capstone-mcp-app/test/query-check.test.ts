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
//   1. Every tool is called with every option, and EVERY query it runs that
//      touches a company table must filter on `org_id = $1` (or, for an
//      INSERT, write `$1` into org_id), with $1 = the caller's company.
//      And each of those queries must run INSIDE a transaction that already
//      set the company (after BEGIN and set_config, before COMMIT/ROLLBACK).
//   2. Only src/db.ts may call set_config, and only with `true`.
//   3. Only src/db.ts may talk to a connection directly (.query( on a client).
import { beforeAll, describe, expect, it } from "vitest";
import { fake } from "./fake-db";
import { useFakeShop } from "./fake-shop";
import { saidYes } from "./confirm-helper";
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
  const text = await res.text();
  try {
    return JSON.parse(text).result;
  } catch {
    return undefined;
  }
}
// Says yes to a confirmation, so the writing statements run too.
const tool = (name: string, args: Record<string, unknown>) => saidYes((a) => request("tools/call", { name, arguments: a }, name), args);

// Every tool that reaches the database, with its options, against a fake shop
// (test/fake-shop.ts) that answers just enough for each write to reach its
// INSERTs and UPDATEs. Phase 5 adds the resources.
const OIL = [{ sku: "OIL-5L", qty: 2 }];
const EVERY_CALL: Array<[string, Record<string, unknown>, string?]> = [
  ["get_company_settings", {}],
  ["update_company_settings", { low_stock_safety_days: 4 }],
  ["show_stock", { filter: "low", supplier: "Al-Madina Traders" }],
  ["find_products", { text: "oil", category: "Oil", include_inactive: true }],
  ["get_product", { sku: "OIL-5L" }],
  ["get_supplier_terms", {}],
  ["get_supplier_terms", { supplier: "Al-Madina Traders" }],
  ["suggest_reorder", { supplier: "Al-Madina Traders" }],
  ["show_dashboard", {}],
  ["whats_pending", {}],
  ["list_purchase_orders", { status: "all", supplier: "Al-Madina Traders" }],
  ["get_purchase_order", { po_number: "PO-0007" }],
  ["add_to_order", { items: OIL }],
  ["add_to_order", { items: OIL, supplier: "Al-Madina Traders" }],
  ["update_order_line", { po_number: "PO-0007", sku: "OIL-5L", qty: 0 }, "draft"],
  ["update_order_line", { po_number: "PO-0007", sku: "OIL-5L", qty: 3 }, "draft"],
  ["submit_order", { po_number: "PO-0007" }, "draft"],
  ["approve_order", { po_number: "PO-0007" }],
  ["reject_order", { po_number: "PO-0007", reason: "Too much" }],
  ["cancel_order", { po_number: "PO-0007", reason: "Not needed" }],
  ["record_delivery", { po_number: "PO-0007", lines: [{ sku: "OIL-5L", received: 8, damaged: 1, short: 1 }] }, "approved"],
  ["record_stock_out", { kind: "sale", lines: OIL }],
  ["record_stock_count", { lines: [{ sku: "OIL-5L", counted: 100 }], note: "check" }],
  ["save_product", { sku: "OIL-5L", reorder_point: 20, supplier: "Al-Madina Traders", unit_cost_rs: 2650, preferred: true }],
  ["save_product", { sku: "GHEE-1", name: "Ghee", category: "Oil", unit: "piece" }],
  ["save_supplier", { name: "Al-Madina Traders", lead_time_days: 3 }],
  ["import_price_list", { supplier: "Al-Madina Traders", csv: "sku,unit_cost\nOIL-5L,2700\nRICE-25,9600", mode: "apply" }],
];

describe("the query check", () => {
  it("every query that touches a company table filters on org_id = $1, and $1 is the caller's company", async () => {
    fake.reset();
    const failed: string[] = [];
    for (const [name, args, status] of EVERY_CALL) {
      useFakeShop({ status: status ?? "submitted" });
      const r = (await tool(name, args)) as { isError?: boolean; content?: { text: string }[] } | undefined;
      // Each call must really run (not stop at a validation error), or the check proves nothing.
      if (!r || r.isError) failed.push(`${name}: ${r?.content?.[0]?.text ?? "no result"}`);
    }
    expect(failed).toEqual([]);
    // Every write statement was reached at least once.
    for (const write of ["INSERT INTO stock_movements", "INSERT INTO purchase_order_lines", "SET status = 'approved'", "INSERT INTO deliveries", "INSERT INTO reminders", "INSERT INTO price_list_imports", "INSERT INTO stock_counts", "INSERT INTO products", "UPDATE suppliers"]) {
      expect(fake.calls.some((c) => c.text.includes(write)), write).toBe(true);
    }
    const company = fake.calls.find((c) => c.text.includes("set_config("))?.params[0];
    expect(company).toBeTruthy();
    // Every statement except the transaction ones: the settings lookup touches
    // a company table too.
    const queries = fake.calls.filter((c) => !/^(BEGIN|COMMIT|ROLLBACK)$/.test(c.text) && !c.text.includes("set_config("));
    // Proof the check really looked at something.
    expect(queries.filter((q) => TOUCHES_COMPANY_TABLE.test(q.text)).length).toBeGreaterThan(0);
    expect(queryProblems(queries, company)).toEqual([]);
    expect(outsideTransaction(fake.calls)).toEqual([]);
  });

  it("catches a query without the company filter (the rule itself is tested too)", () => {
    const leaky = [{ text: "SELECT * FROM products p WHERE p.name ILIKE $1", params: ["%rice%"] }];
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
