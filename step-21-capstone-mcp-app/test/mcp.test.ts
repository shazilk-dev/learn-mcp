import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { fake } from "./fake-db";
import { fetchWorker } from "./worker";

import { signUpAndConnect } from "./oauth";

// MCP 2026-07-28 has no handshake: every request carries its own protocol
// version, client info and capabilities in `_meta`. We write that by hand here
// so you can see exactly what a client sends.
const VERSION = "2026-07-28";
const META = {
  "io.modelcontextprotocol/protocolVersion": VERSION,
  "io.modelcontextprotocol/clientInfo": { name: "step-21-test", version: "1.0.0" },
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

// Every tool of PLAN.md 2.4, and which of them change something.
const READS = [
  "show_stock", "find_products", "get_product", "get_supplier_terms", "suggest_reorder", "list_purchase_orders", "get_purchase_order",
  "show_dashboard", "whats_pending", "list_my_companies", "get_company_settings", "list_company_members",
];
const WRITES = [
  "add_to_order", "update_order_line", "submit_order", "approve_order", "reject_order", "cancel_order", "record_stock_out", "record_stock_count",
  "record_delivery", "import_price_list", "save_product", "save_supplier", "update_company_settings", "invite_member", "remove_member",
];
const TOOLS = [...READS, ...WRITES];
// Only the ones that overwrite, remove or call something off.
const DESTRUCTIVE = ["update_company_settings", "remove_member", "cancel_order"];

describe("tools/list", () => {
  it("lists exactly the tools of PLAN.md 2.4, each with a useful description", async () => {
    const { result } = await rpc(1, "tools/list");
    expect((result.tools ?? []).map((t) => t.name).sort()).toEqual([...TOOLS].sort());
    for (const tool of result.tools ?? []) expect((tool.description ?? "").length).toBeGreaterThan(80);
  });

  it("marks the writing tools as writing, and only the ones that overwrite or remove as destructive", async () => {
    const { result } = await rpc(1, "tools/list");
    for (const tool of result.tools ?? []) {
      expect(tool.annotations?.readOnlyHint, tool.name).toBe(!WRITES.includes(tool.name));
      expect(tool.annotations?.destructiveHint, tool.name).toBe(DESTRUCTIVE.includes(tool.name));
      expect(tool.annotations?.openWorldHint, tool.name).toBe(false);
    }
  });

  // ChatGPT rejects the whole tool list when one schema pattern uses \p{...}
  // (Unicode classes). Claude accepts it, so only this test would notice.
  it("puts no pattern in any schema that ChatGPT cannot read", async () => {
    const { result } = await rpc(1, "tools/list");
    for (const tool of result.tools ?? []) {
      expect(JSON.stringify(tool), tool.name).not.toMatch(/"pattern":"(?:[^"\\]|\\.)*\\\\[pP]\{/);
    }
  });

  it("offers no tool that takes SQL, a company id or a user id", async () => {
    const { result } = await rpc(1, "tools/list");
    for (const tool of (result.tools ?? []) as unknown as { inputSchema: { properties?: Record<string, unknown> } }[]) {
      const fields = Object.keys(tool.inputSchema.properties ?? {});
      for (const f of fields) expect(f).not.toMatch(/sql|query|org|company|user|tenant/i);
    }
  });
});

describe("get_company_settings", () => {
  it("reads the settings inside the company's own transaction", async () => {
    const { result } = await callTool(2, "get_company_settings", {});
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent?.time_zone).toBe("Asia/Karachi");
    const settingsCall = fake.calls.find((c) => /FROM company_settings/.test(c.text));
    expect(settingsCall).toBeDefined();
    // Same connection as the set_config that chose the company: one transaction.
    const setCompany = fake.calls.find((c) => c.text.includes("set_config(") && c.conn === settingsCall!.conn);
    expect(setCompany).toBeDefined();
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
