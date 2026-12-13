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

// Every tool that reaches the database, with every option. Phase 3 adds the
// inventory tools (and Phase 5 the resources) here, with a fake that answers
// just enough for each write to reach its INSERTs.
const EVERY_CALL: Array<[string, Record<string, unknown>]> = [
  ["get_company_settings", {}],
  ["update_company_settings", { low_stock_safety_days: 4 }],
];

describe("the query check", () => {
  it("every query that touches a company table filters on org_id = $1, and $1 is the caller's company", async () => {
    fake.reset();
    for (const [name, args] of EVERY_CALL) await tool(name, args);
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
