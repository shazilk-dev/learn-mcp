// END TO END: two (then three) companies use the real Worker over MCP, on a
// real Postgres, as the Worker's own database role. What one company writes,
// the others must never see. Nothing is faked: real sign-in, real tools, real
// row-level security, real audit log.
import { env, exports } from "cloudflare:workers";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { copyDemoData } from "../../db/seed";
import { setTenant } from "../../scripts/tenants";
import { BASE, companyOf, connect, signUp } from "../../tests/tenancy/people";

const VERSION = "2026-07-28";
const run = crypto.randomUUID().slice(0, 8); // so a second run does not meet the first one's people
const e2e = env as unknown as { E2E_OWNER_SHARED: string; E2E_OWNER_ENTERPRISE: string };

type ToolReply = { isError?: boolean; content: { text: string }[]; structuredContent?: any };
async function rpc(token: string, method: string, params: Record<string, unknown>, name: string) {
  const res = await exports.default.fetch(`${BASE}/mcp`, {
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
          "io.modelcontextprotocol/clientInfo": { name: "e2e", version: "1.0.0" },
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    }),
  });
  return (await res.json()) as { result?: any; error?: { message: string } };
}
const tool = async (token: string, name: string, args: Record<string, unknown> = {}) => (await rpc(token, "tools/call", { name, arguments: args }, name)).result as ToolReply;

async function owner<T>(url: string, work: (client: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client({ connectionString: url });
  client.on("error", () => {}); // the socket reports its own close (see src/db.ts)
  await client.connect();
  try {
    return await work(client);
  } finally {
    await client.end();
  }
}

const seed = (url: string, orgId: string) => owner(url, (c) => copyDemoData(async (text, params) => (await c.query(text, params)).rowCount ?? 0, orgId));

// Only one company can be routed to each dedicated database, so the routing row
// is removed before and after: a second run, and the SQL tests, start clean.
const forgetRouting = async () => {
  for (const url of [e2e.E2E_OWNER_SHARED, e2e.E2E_OWNER_ENTERPRISE]) await owner(url, (c) => c.query("DELETE FROM tenants WHERE db_binding = 'HYPERDRIVE_ENTERPRISE'"));
};

const MARKER = `Alpha Only Traders ${run}`;
const people = { alpha: { email: `alpha-${run}@example.com` }, bravo: { email: `bravo-${run}@example.com` }, delta: { email: `delta-${run}@example.com` } };
let alpha = "";
let bravo = "";
let delta = ""; // an enterprise company: its own database
const logs: string[] = [];

beforeAll(async () => {
  vi.spyOn(console, "log").mockImplementation((line: unknown) => void logs.push(String(line)));

  alpha = (await connect(await signUp(people.alpha.email, "Alpha Admin"))).token;
  bravo = (await connect(await signUp(people.bravo.email, "Bravo Admin"))).token;
  delta = (await connect(await signUp(people.delta.email, "Delta Admin"))).token;

  await seed(e2e.E2E_OWNER_SHARED, companyOf(alpha));
  await seed(e2e.E2E_OWNER_SHARED, companyOf(bravo));
  // Delta is on the enterprise tier: the router must send it to the second database.
  await forgetRouting();
  await owner(e2e.E2E_OWNER_SHARED, (shared) =>
    owner(e2e.E2E_OWNER_ENTERPRISE, (dedicated) => setTenant({ shared, dedicated: async () => dedicated }, companyOf(delta), { tier: "enterprise", binding: "HYPERDRIVE_ENTERPRISE" })),
  );
  await seed(e2e.E2E_OWNER_ENTERPRISE, companyOf(delta));
  // One customer only Alpha has.
  await owner(e2e.E2E_OWNER_SHARED, (c) => c.query("UPDATE customers SET name = $2 WHERE org_id = $1 AND customer_id = 1", [companyOf(alpha), MARKER]));
});
afterAll(async () => {
  vi.restoreAllMocks();
  await forgetRouting();
});

describe("end to end, over MCP, on a real database", () => {
  let order = "";

  it("a company finds its own customer, and the others do not", async () => {
    const search = (token: string) => tool(token, "find_customers_and_products", { text: "Alpha Only" });
    expect((await search(alpha)).structuredContent.customers).toHaveLength(1);
    for (const other of [bravo, delta]) {
      const reply = await search(other);
      expect(reply.isError).toBeFalsy();
      expect(reply.structuredContent.customers).toEqual([]);
    }
  });

  it("an order one company creates cannot be opened by another, as a tool or as a resource", async () => {
    const before = (await tool(bravo, "get_sales_summary", { group_by: "month", period: "all_time" })).structuredContent.totals;
    // Step 19: the composed dashboard reads the same company-only figures.
    const views = ["kpis", "top_customers", "recent_orders"];
    const dashboardBefore = (await tool(bravo, "show_dashboard", { views, period: "all_time" })).structuredContent;
    const created = await tool(alpha, "create_order", { customer_id: 1, lines: [{ product_id: 1, quantity: 3 }] });
    expect(created.isError, created.content[0]?.text).toBeFalsy();
    order = created.structuredContent.order_id;

    expect((await tool(alpha, "get_order", { order_number: order })).structuredContent.customer).toBe(MARKER);
    for (const other of [bravo, delta]) {
      const reply = await tool(other, "get_order", { order_number: order });
      expect(reply.isError).toBe(true);
      expect(reply.content[0]!.text).not.toContain("Alpha");
      const uri = `stockroom://orders/${order}`;
      const resource = await rpc(other, "resources/read", { uri }, uri);
      expect(JSON.stringify(resource)).not.toContain("Alpha");
    }
    // Bravo's dashboard did not move either, and names nothing of Alpha's.
    const dashboardAfter = (await tool(bravo, "show_dashboard", { views, period: "all_time" })).structuredContent;
    expect(dashboardAfter.panels).toEqual(dashboardBefore.panels);
    expect(JSON.stringify(dashboardAfter)).not.toContain("Alpha");
    // Bravo's totals did not move.
    expect((await tool(bravo, "get_sales_summary", { group_by: "month", period: "all_time" })).structuredContent.totals).toEqual(before);
  });

  it("the enterprise company's order is written to its own database only", async () => {
    const created = await tool(delta, "create_order", { customer_id: 2, lines: [{ product_id: 1, quantity: 1 }] });
    expect(created.isError, created.content[0]?.text).toBeFalsy();
    const count = (url: string) => owner(url, async (c) => Number((await c.query("SELECT count(*) AS n FROM orders WHERE org_id = $1", [companyOf(delta)])).rows[0]!.n));
    expect(await count(e2e.E2E_OWNER_ENTERPRISE)).toBeGreaterThan(0);
    expect(await count(e2e.E2E_OWNER_SHARED)).toBe(0);
  });

  it("the audit log records the call under the company that made it", async () => {
    await vi.waitFor(async () => {
      const rows = await owner(e2e.E2E_OWNER_SHARED, async (c) => (await c.query("SELECT org_id, outcome FROM audit_log WHERE action = 'create_order' AND org_id = ANY($1)", [[companyOf(alpha), companyOf(bravo)]])).rows);
      expect(rows).toEqual([{ org_id: companyOf(alpha), outcome: "ok" }]);
    });
  });

  it("logs each tool call as data, with no email, customer name or argument in it", () => {
    const calls = logs.filter((l) => l.startsWith('{"event":"tool_call"')).map((l) => JSON.parse(l));
    const create = calls.find((c) => c.tool === "create_order" && c.tenant === `org:${companyOf(alpha)}`);
    expect(create).toMatchObject({ outcome: "ok" });
    expect(create.userId).toBeTruthy();
    expect(typeof create.ms).toBe("number");
    const everything = logs.join("\n");
    for (const secret of [people.alpha.email, people.bravo.email, MARKER, "Alpha Admin", alpha, bravo]) expect(everything).not.toContain(secret);
  });
});
