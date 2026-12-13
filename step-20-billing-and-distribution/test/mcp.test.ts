import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { fake } from "./fake-db";
import { fetchWorker } from "./worker";
import { QUESTION_NAMES, COMPARISON_NAMES } from "../src/sales";

import { signUpAndConnect } from "./oauth";

// MCP 2026-07-28 has no handshake: every request carries its own protocol
// version, client info and capabilities in `_meta`. We write that by hand here
// so you can see exactly what a client sends.
const VERSION = "2026-07-28";
const META = {
  "io.modelcontextprotocol/protocolVersion": VERSION,
  "io.modelcontextprotocol/clientInfo": { name: "step-11-test", version: "1.0.0" },
  "io.modelcontextprotocol/clientCapabilities": {},
};

interface ProtocolResult {
  resources?: { uri: string; name: string; mimeType?: string }[];
  resourceTemplates?: { uriTemplate: string }[];
  contents?: { uri: string; text?: string; mimeType?: string }[];
  prompts?: { name: string; arguments?: { name: string; required?: boolean }[] }[];
  messages?: { role: string; content: { type: string; text: string } }[];
}

interface ToolResult extends ProtocolResult {
  isError?: boolean;
  content: { type: string; text: string }[];
  structuredContent?: Record<string, unknown>;
  tools?: { name: string; description?: string; annotations?: Record<string, unknown> }[];
}

// Every MCP call now needs a token. The first signed-up user is the admin of
// their own personal company; tests that need someone else pass another token.
let adminToken = "";
beforeAll(async () => {
  adminToken = (await signUpAndConnect("owner@example.com", "Owner")).token;
});

async function rpc(id: number, method: string, params: Record<string, unknown> = {}, name?: string, expectOk = true, token = adminToken) {
  const response = await fetchWorker("https://example.com/mcp", {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": VERSION,
      "mcp-method": method,
      ...(name ? { "mcp-name": name } : {}),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params: { ...params, _meta: META } }),
  });
  if (expectOk) expect(response.status).toBe(200);
  const body = (await response.json()) as { id: number; result: ToolResult; error?: { code: number; message: string } };
  return body;
}

const callTool = (id: number, name: string, args: Record<string, unknown>) =>
  rpc(id, "tools/call", { name, arguments: args }, name);

beforeEach(() => fake.reset());

describe("tools/list", () => {
  it("lists the sales tools, step 07's company tools, step 08's search tools step 09's order form, step 10's playbook tools, step 11's draft tools, step 12's import tools, step 13's report tools, step 14's task tools and step 15's event tool, each with a useful description", async () => {
    const { result } = await rpc(1, "tools/list");
    expect(result.tools?.map((t) => t.name).sort()).toEqual([
      "add_policy_document",
      "add_to_draft",
      "answer_business_question",
      "approve_report",
      "bulk_import_orders",
      "cancel_report",
      "clear_draft",
      "compare_designs",
      "confirm_report_size",
      "create_order",
      "describe_schema",
      "find_customers_and_products",
      "find_products",
      "generate_sales_report",
      "get_company_playbook",
      "get_company_settings",
      "get_import_status",
      "get_order",
      "get_report_status",
      "get_sales_summary",
      "invite_member",
      "list_company_members",
      "list_my_companies",
      "list_orders",
      "list_recent_events",
      "open_order_form",
      "remove_member",
      "search_sales_policy",
      "show_dashboard",
      "start_sales_report",
      "submit_draft",
      "update_company_playbook",
      "update_company_settings",
      "view_draft",
      "get_my_plan",
      "upgrade_plan",
    ].sort());
    for (const tool of result.tools ?? []) expect((tool.description ?? "").length).toBeGreaterThan(80);
  });

  it("marks the writing tools as writing, and only the ones that overwrite or remove as destructive", async () => {
    const { result } = await rpc(1, "tools/list");
    const writes = ["add_to_draft", "clear_draft", "submit_draft", "create_order", "update_company_playbook", "update_company_settings", "invite_member", "remove_member", "add_policy_document", "bulk_import_orders", "start_sales_report", "approve_report", "generate_sales_report", "confirm_report_size", "cancel_report", "upgrade_plan"];
    // cancel_report stops a job for good (a new report can be started, but not that one).
    const destructive = ["clear_draft", "update_company_playbook", "update_company_settings", "remove_member", "add_policy_document", "cancel_report"];
    for (const tool of result.tools ?? []) {
      expect(tool.annotations?.readOnlyHint, tool.name).toBe(!writes.includes(tool.name));
      expect(tool.annotations?.destructiveHint, tool.name).toBe(destructive.includes(tool.name));
      expect(tool.annotations?.openWorldHint, tool.name).toBe(false);
    }
    // create_order ADDS a row each time it is called, so a retry is not harmless.
    const create = result.tools?.find((t) => t.name === "create_order");
    expect(create?.annotations?.idempotentHint).toBe(false);
  });

  // ChatGPT rejects the whole tool list when one schema pattern uses \p{...}
  // (Unicode classes). Claude accepts it, so only this test would notice.
  it("puts no pattern in any schema that ChatGPT cannot read", async () => {
    const { result } = await rpc(1, "tools/list");
    for (const tool of result.tools ?? []) {
      expect(JSON.stringify(tool), tool.name).not.toMatch(/"pattern":"(?:[^"\\]|\\.)*\\\\[pP]\{/);
    }
  });

  it("names all ten questions and every comparison topic in the descriptions", async () => {
    const { result } = await rpc(1, "tools/list");
    const by = Object.fromEntries((result.tools ?? []).map((t) => [t.name, t.description ?? ""]));
    expect(QUESTION_NAMES).toHaveLength(10);
    for (const q of QUESTION_NAMES) expect(by.answer_business_question).toContain(q);
    for (const c of COMPARISON_NAMES) expect(by.compare_designs).toContain(c);
  });

  it("offers no tool that takes SQL, a company id or a user id", async () => {
    const { result } = await rpc(1, "tools/list");
    for (const tool of (result.tools ?? []) as unknown as { inputSchema: { properties?: Record<string, unknown> } }[]) {
      const fields = Object.keys(tool.inputSchema.properties ?? {});
      for (const f of fields) expect(f).not.toMatch(/sql|query|org|company|user|tenant/i);
    }
  });
});

describe("answer_business_question", () => {
  it("runs the fixed query for the chosen question and returns rows plus a text summary", async () => {
    fake.respond = (text) =>
      text.includes("AS has") ? [{ has: true }] : [{ product: "Basmati Rice 5kg", category: "Rice & Flour", units: 120, revenue: 230000 }];
    const { result } = await callTool(1, "answer_business_question", { question: "top_products", period: "all_time", limit: 3 });
    expect(result.isError).toBeFalsy();
    const out = result.structuredContent as { question: string; currency: string; period: { from: string }; rows: unknown[] };
    expect(out).toMatchObject({ question: "top_products", currency: "PKR", period: { from: "1900-01-01" } });
    expect(out.rows).toEqual([{ product: "Basmati Rice 5kg", category: "Rice & Flour", units: 120, revenue: 230000 }]);
    expect(result.content[0]?.text).toContain("Basmati Rice 5kg");
    // The SQL is ours, with parameters: company, from, to, limit.
    const call = fake.toolQueries()[0]!;
    expect(call.text).toContain("LIMIT $4::int");
    expect(call.params.slice(1)).toEqual(["1900-01-01", "9999-01-01", 3]);
  });

  it("turns a specific month into a date range", async () => {
    await callTool(1, "answer_business_question", { question: "monthly_revenue", month: "2026-02" });
    expect(fake.toolQueries()[0]?.params.slice(1)).toEqual(["2026-02-01", "2026-03-01"]);
  });

  it("rejects an unknown question, a bad month and a limit above 20 before any SQL runs", async () => {
    for (const args of [
      { question: "drop_tables" },
      { question: "top_products", month: "March" },
      { question: "top_products", month: "2026-13" },
      { question: "top_products", limit: 500 },
      { question: "top_products", period: "forever" },
    ]) {
      const { result } = await callTool(1, "answer_business_question", args);
      expect(result.isError, JSON.stringify(args)).toBe(true);
    }
    expect(fake.toolQueries()).toEqual([]);
  });

  it("explains how to load data when the company has none", async () => {
    fake.respond = (text) => (text.includes("AS has") ? [{ has: false }] : []);
    const { result } = await callTool(1, "answer_business_question", { question: "best_customers" });
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("db:seed:mine");
  });

  it("returns a clear, recoverable error when the database is unreachable", async () => {
    fake.respond = () => {
      throw new Error("fetch failed: connection refused at secret-host.neon.tech");
    };
    const { result } = await callTool(1, "answer_business_question", { question: "top_products" });
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("try again");
    // Never leak connection details to the model.
    expect(result.content[0]?.text).not.toContain("neon.tech");
  });
});

describe("compare_designs", () => {
  it("returns both answers and the explanation of the anomaly", async () => {
    fake.respond = (text) =>
      text.includes("staging.flat_sales") && text.includes("different_values")
        ? [{ email: "owner@dailyneeds.example", cities: '"Islamabad", "Rawalpindi"', different_values: 2 }]
        : text.includes("FROM customers")
          ? [{ email: "owner@dailyneeds.example", city: "Islamabad" }]
          : [];
    const { result } = await callTool(1, "compare_designs", { topic: "customer_cities" });
    expect(result.isError).toBeFalsy();
    const out = result.structuredContent as { flatSpreadsheet: unknown[]; normalizedTables: unknown[]; explanation: string };
    expect(out.flatSpreadsheet).toHaveLength(1);
    expect(out.normalizedTables).toEqual([{ email: "owner@dailyneeds.example", city: "Islamabad" }]);
    expect(out.explanation).toContain("UPDATE ANOMALY");
  });

  it("rejects an unknown topic", async () => {
    const { result } = await callTool(1, "compare_designs", { topic: "everything" });
    expect(result.isError).toBe(true);
  });
});

describe("describe_schema", () => {
  it("builds the table list from Postgres's own catalog", async () => {
    fake.respond = (text) =>
      text.includes("information_schema.columns")
        ? [{ table_name: "orders", column_name: "org_id", data_type: "text", nullable: false, description: null }]
        : text.includes("pg_constraint")
          ? [{ table_name: "orders", kind: "p", definition: "PRIMARY KEY (org_id, order_id)" }]
          : text.includes("obj_description")
            ? [{ table_name: "orders", description: "One row per sales order." }]
            : [];
    const { result } = await callTool(1, "describe_schema", {});
    expect(result.isError).toBeFalsy();
    const tables = (result.structuredContent as { tables: { table: string; constraints: { kind: string }[] }[] }).tables;
    expect(tables.map((t) => t.table)).toEqual(["customers", "categories", "products", "orders", "order_items"]);
    expect(tables.find((t) => t.table === "orders")?.constraints[0]?.kind).toBe("primary key");
    expect(result.content[0]?.text).toContain("PRIMARY KEY (org_id, order_id)");
  });
});

describe("protocol and routing", () => {
  const post = (path: string, version: string) =>
    fetchWorker(`https://example.com${path}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${adminToken}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": version,
        "mcp-method": "tools/list",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/list",
        params: { _meta: { ...META, "io.modelcontextprotocol/protocolVersion": version } },
      }),
    });

  it("refuses a protocol version it does not support, and says which it supports", async () => {
    const response = await post("/mcp", "1999-01-01");
    expect(response.status).toBe(400);
    const body = (await response.json()) as { error: { code: number; data: { supported: string[] } } };
    expect(body.error.code).toBe(-32022);
    expect(body.error.data.supported).toContain(VERSION);
  });

  it("does not serve MCP on any other path", async () => {
    const response = await post("/not-mcp", VERSION);
    expect(response.status).toBe(404);
  });

  it("keeps no state: listing tools twice gives the same answer", async () => {
    const first = await rpc(1, "tools/list");
    const second = await rpc(2, "tools/list");
    expect(second.result).toEqual(first.result);
  });
});
