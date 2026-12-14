// END TO END: two shops use the real Worker over MCP, on a real Postgres, as
// the Worker's own database role. Nothing is faked: real sign-in, real tools,
// real row-level security, the real order Workflow, the real audit log.
//
// Alpha gets Noor Traders' demo data, Bravo gets Karachi Kiryana's. Both shops
// have an OIL-COOK-5L and a PO-0001, which is the point: the same names must
// still never reach across.
import { env, exports } from "cloudflare:workers";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { seedCompany } from "../../db/seed";
import { KARACHI_KIRYANA, NOOR_TRADERS, type CompanySeed } from "../../db/seed-data";
import { saidYes } from "../confirm-helper";
import { BASE, companyOf, connect, signUp } from "../../tests/tenancy/people";

const VERSION = "2026-07-28";
const run = crypto.randomUUID().slice(0, 8); // so a second run does not meet the first one's people
const e2e = env as unknown as { E2E_OWNER: string };

// Straight to the Worker's own fetch handler, with its real database (the
// tests/tenancy helpers plug in the recording fake instead, so they can't be used here).
async function mcp(token: string, method: string, params: Record<string, unknown>, name: string) {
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
  return { status: res.status, body: (await res.json()) as { result?: any; error?: { message: string } } };
}
type ToolReply = { isError?: boolean; content: { text: string }[]; structuredContent?: any };
// Says "yes" when a tool asks to confirm, with the word it asked for (test/confirm-helper.ts).
const tool = (token: string, name: string, args: Record<string, unknown> = {}) =>
  saidYes(async (a) => (await mcp(token, "tools/call", { name, arguments: a }, name)).body.result as ToolReply, args);

async function owner<T>(work: (client: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client({ connectionString: e2e.E2E_OWNER });
  client.on("error", () => {}); // the socket reports its own close (see src/db.ts)
  await client.connect();
  try {
    return await work(client);
  } finally {
    await client.end();
  }
}
const seed = (orgId: string, company: CompanySeed) =>
  owner(async (c) => {
    await c.query("BEGIN");
    await seedCompany(async (text, params) => (await c.query(text, params)).rows, orgId, company);
    await c.query("COMMIT");
    // As scripts/seed.ts does: fresh planner statistics after a bulk load, or the
    // stock view's plan can take seconds and pass the Worker's query limit.
    await c.query("ANALYZE");
  });

const people = { alpha: `alpha-${run}@example.com`, bravo: `bravo-${run}@example.com` };
let alpha = "";
let bravo = "";
const logs: string[] = [];
async function onHand(token: string, sku: string): Promise<number> {
  const reply = await tool(token, "get_product", { sku });
  const n = reply.structuredContent?.product?.on_hand;
  if (typeof n !== "number") throw new Error(`get_product ${sku} gave no stock: ${JSON.stringify(reply)}`);
  return n;
}

beforeAll(async () => {
  vi.spyOn(console, "log").mockImplementation((line: unknown) => void logs.push(String(line)));
  alpha = (await connect(await signUp(people.alpha, "Alpha Owner"))).token;
  bravo = (await connect(await signUp(people.bravo, "Bravo Owner"))).token;
  await seed(companyOf(alpha), NOOR_TRADERS);
  await seed(companyOf(bravo), KARACHI_KIRYANA);
});
afterAll(() => vi.restoreAllMocks());

describe("end to end, over MCP, on a real database", () => {
  let po = "";

  it("each shop sees its own stock: the same sku has different numbers, and a sku only Noor has is 'not found' for Bravo", async () => {
    const a = await onHand(alpha, "OIL-COOK-5L");
    const b = await onHand(bravo, "OIL-COOK-5L");
    expect(a).toBeTypeOf("number");
    expect(b).toBeTypeOf("number");
    expect(a).not.toBe(b);
    expect((await tool(alpha, "get_product", { sku: "TEA-ROY-950" })).isError).toBeFalsy();
    const foreign = await tool(bravo, "get_product", { sku: "TEA-ROY-950" });
    expect(foreign.isError).toBe(true);
    expect(foreign.content[0]!.text).not.toContain("Royal Leaf");
  });

  it("many sales in one message lower only the seller's stock", async () => {
    const before = { a: await onHand(alpha, "OIL-COOK-5L"), b: await onHand(bravo, "OIL-COOK-5L") };
    const sale = await tool(alpha, "record_stock_out", { kind: "sale", lines: [{ sku: "OIL-COOK-5L", qty: 2 }, { sku: "SUGAR-KG", qty: 3 }] });
    expect(sale.isError, JSON.stringify(sale)).toBeFalsy();
    expect(await onHand(alpha, "OIL-COOK-5L")).toBe(before.a! - 2);
    expect(await onHand(bravo, "OIL-COOK-5L")).toBe(before.b);
  });

  it("selling more than is on the shelf saves nothing, and says what is there", async () => {
    const before = await onHand(alpha, "OIL-COOK-5L");
    const tooMany = await tool(alpha, "record_stock_out", { kind: "sale", lines: [{ sku: "SUGAR-KG", qty: 1 }, { sku: "OIL-COOK-5L", qty: before! + 1 }] });
    expect(tooMany.isError).toBe(true);
    expect(tooMany.content[0]!.text).toContain("OIL-COOK-5L");
    expect(await onHand(alpha, "OIL-COOK-5L")).toBe(before);
  });

  it("an order goes draft -> submitted -> approved (with a WhatsApp link) -> delivered short, which opens a shortage claim", async () => {
    const added = await tool(alpha, "add_to_order", { items: [{ sku: "OIL-COOK-5L", qty: 8 }] });
    expect(added.isError, added.content[0]?.text).toBeFalsy();
    po = added.structuredContent.orders[0].po_number;
    expect((await tool(alpha, "submit_order", { po_number: po })).structuredContent.order_status).toBe("submitted");

    // The owner says yes (the helper sends the second call with the PO number they typed).
    const approved = await tool(alpha, "approve_order", { po_number: po });
    expect(approved.isError, approved.content[0]?.text).toBeFalsy();
    expect(approved.structuredContent.order_status).toBe("approved");
    expect(approved.structuredContent.whatsapp_link).toMatch(/^https:\/\/wa\.me\/92[0-9]{10}\?text=/);

    const qty = approved.structuredContent.lines[0].qty_ordered as number;
    const delivered = await tool(alpha, "record_delivery", { po_number: po, lines: [{ sku: "OIL-COOK-5L", received: qty - 2, short: 2 }] });
    expect(delivered.isError, delivered.content[0]?.text).toBeFalsy();
    // Every unit is now accounted for (6 in, 2 short), so the order is received; the claim stays open.
    expect(delivered.structuredContent.order_status).toBe("received");
    expect(delivered.structuredContent.shortage_claim).toMatchObject({ units_short: 2 });
    const pending = (await tool(alpha, "whats_pending")).structuredContent;
    expect(pending.shortage_claims.map((c: { po_number: string }) => c.po_number)).toContain(po);
  });

  it("Bravo can't open, approve, cancel or receive Alpha's new order by its number, as a tool or a resource", async () => {
    // Bravo has its own low PO numbers; Alpha's new order has a number Bravo doesn't.
    expect((await tool(bravo, "list_purchase_orders", {})).structuredContent.orders.map((o: { po_number: string }) => o.po_number)).not.toContain(po);
    for (const [name, args] of [
      ["get_purchase_order", { po_number: po }],
      ["approve_order", { po_number: po }],
      ["cancel_order", { po_number: po, reason: "e2e" }],
      ["record_delivery", { po_number: po, lines: [{ sku: "OIL-COOK-5L", received: 1 }] }],
    ] as const) {
      const reply = await tool(bravo, name, args);
      expect(reply.isError, `${name}: ${JSON.stringify(reply.structuredContent)}`).toBe(true);
      expect(reply.content[0]!.text).not.toContain("Punjab Oil");
    }
    // Alpha's order is untouched.
    expect((await tool(alpha, "get_purchase_order", { po_number: po })).structuredContent.order_status).toBe("received");
    // Alpha's supplier, by its row id, reads as missing for Bravo.
    const supplierId = await owner(async (c) => Number((await c.query("SELECT id FROM suppliers WHERE org_id = $1 ORDER BY id LIMIT 1", [companyOf(alpha)])).rows[0]!.id));
    const uri = `stockroom://suppliers/${supplierId}`;
    const read = await mcp(bravo, "resources/read", { uri }, uri);
    expect(JSON.stringify(read.body)).not.toMatch(/Al-Madina|Punjab Oil|Chai Ghar/);
  });

  it("Bravo's dashboard names nothing of Alpha's after Alpha sold and ordered", async () => {
    const dash = (await tool(bravo, "show_dashboard")).structuredContent;
    expect(JSON.stringify(dash)).not.toMatch(/Royal Leaf|Punjab Oil|Al-Madina/);
  });

  it("the audit log has Alpha's calls under Alpha's company only", async () => {
    await vi.waitFor(async () => {
      const rows = await owner(async (c) => (await c.query("SELECT org_id, outcome FROM audit_log WHERE action = 'approve_order' AND org_id = ANY($1) ORDER BY id", [[companyOf(alpha), companyOf(bravo)]])).rows);
      expect(rows.filter((r) => r.org_id === companyOf(alpha)).map((r) => r.outcome)).toEqual(["confirmation_requested", "ok"]);
      expect(rows.filter((r) => r.org_id === companyOf(bravo)).every((r) => r.outcome !== "ok")).toBe(true);
    });
  });

  it("logs each tool call as data: no email, name, sku or argument", () => {
    const calls = logs.filter((l) => l.startsWith('{"event":"tool_call"')).map((l) => JSON.parse(l));
    expect(calls.find((c) => c.tool === "approve_order" && c.tenant === `org:${companyOf(alpha)}` && c.outcome === "ok")).toBeDefined();
    const everything = logs.join("\n");
    for (const secret of [people.alpha, people.bravo, "Alpha Owner", "OIL-COOK-5L", "Punjab Oil", alpha, bravo]) expect(everything).not.toContain(secret);
  });
});
