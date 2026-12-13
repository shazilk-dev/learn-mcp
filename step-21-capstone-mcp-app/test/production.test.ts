// Step 06's Worker tests: the forTenant transaction and what reaches the logs.
// (Phase 3 adds the inventory tools' own validation tests.) The database is the recording fake
// (test/fake-db.ts) behind the REAL forTenant from src/db.ts.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { fake } from "./fake-db";
import { signUpAndConnect } from "./oauth";
import { fetchWorker } from "./worker";

const VERSION = "2026-07-28";
const META = {
  "io.modelcontextprotocol/protocolVersion": VERSION,
  "io.modelcontextprotocol/clientInfo": { name: "step-21-test", version: "1.0.0" },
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

// get_company_settings is the one database tool of this phase: its query is
// answered by fake.settings, so a test makes it fail through fake.settings.
const failSettings = (error: Error) => {
  fake.settings = () => {
    throw error;
  };
};

describe("forTenant: one transaction per tool call, company set for that transaction only", () => {
  it("runs BEGIN, set_config(company, true) with a time limit, the queries, then COMMIT, on one connection", async () => {
    await tool("get_company_settings");
    const calls = fake.lastTransaction();
    const texts = calls.map((c) => c.text);
    expect(texts[0]).toBe("BEGIN");
    expect(texts[1]).toBe("SELECT set_config('app.tenant_id', $1, true), set_config('statement_timeout', $2, true)");
    expect(calls[1]?.params).toEqual([expect.any(String), "3000"]);
    expect(texts.at(-1)).toBe("COMMIT");
    // One connection: the tool's one transaction (no router lookup: shared tier only).
    expect(fake.opened).toBe(1);
    expect(fake.released).toBe(1);
  });

  it("sets the SAME company as $1 of the query, and it is the token's company", async () => {
    await tool("get_company_settings");
    const org = companySet();
    expect(org).toBeTruthy();
    const settingsQuery = fake.calls.find((c) => /FROM company_settings/.test(c.text));
    expect(settingsQuery?.params[0]).toBe(org);
  });

  it("rolls back and still gives the connection back when a query fails", async () => {
    failSettings(new Error("boom"));
    const result = await tool("get_company_settings");
    expect(result.isError).toBe(true);
    const calls = fake.lastTransaction();
    expect(calls.at(-1)?.text).toBe("ROLLBACK");
    expect(calls.some((c) => c.text === "COMMIT")).toBe(false);
    expect(fake.released).toBe(1);
  });

  it("turns a query timeout into a clear 'try again' message", async () => {
    failSettings(Object.assign(new Error("canceling statement due to statement timeout"), { code: "57014" }));
    const result = await tool("get_company_settings");
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("did not answer in time");
  });
});

describe("logs (lesson 19.10, gap 6)", () => {
  it("log one line per call with company, request, database, tool, outcome and time, never rows, SQL or error text", async () => {
    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...args) => void lines.push(args.join(" ")));
    vi.spyOn(console, "error").mockImplementation((...args) => void lines.push(args.join(" ")));
    await tool("get_company_settings");
    failSettings(new Error("duplicate key: Key (org_id, email)=(x, secret@rival.example)"));
    await tool("get_company_settings");
    const logged = lines.join("\n");
    expect(lines.length).toBe(2);
    expect(JSON.parse(lines[0]!)).toMatchObject({ tool: "get_company_settings", outcome: "ok", tenant: expect.stringMatching(/^org:./), requestId: expect.any(String), db: "shared", ms: expect.any(Number) });
    expect(JSON.parse(lines[1]!)).toMatchObject({ tool: "get_company_settings", outcome: "error", errorType: "db_unavailable" });
    expect(logged).not.toContain("secret@rival");
    expect(logged).not.toMatch(/SELECT|FROM/);
  });
});
