// THE CROSS-TENANT SUITE against REAL Postgres: the real server, the real
// router and the real SQL, logged in as app_connector, on TWO databases.
//
//   DATABASE_URL             the shared dev database (OWNER string)
//   DATABASE_URL_ENTERPRISE  the dedicated dev database (OWNER string)
//   npm run db:migrate:all   first
//
//   Company A "xt-ayesha"  shared tier, a copy of the demo data
//   Company C "xt-carl"    shared tier too: A's neighbour in the same tables
//   Company B "xt-bilal"   enterprise: its rows live in the dedicated database
//
// B and C carry names containing "Rival Secret" and the order SO-9001. Nothing
// A does may ever show them. These tests COMMIT (the router opens its own
// transactions), so they delete their companies before and after.
import { saidYes } from "../../../test/confirm-helper";
import { confirmCodec, confirmations } from "../../../src/confirm";
import { createMcpHandler } from "@modelcontextprotocol/server";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { copyDemoData } from "../../../db/seed";
import { setTenant } from "../../../scripts/tenants";
import { tenantDb, type Db, type Row, type SharedDb } from "../../../src/db";
import { openBilling } from "../../../test/billing-helper";
import { testLexicon, toVectorLiteral } from "../../../src/embeddings";
import type { Members } from "../../../src/members";
import { resolveRoute, type Databases } from "../../../src/router";
import { orderFromDraft } from "../../../src/orders";
import type { ReportRuns } from "../../../src/report-tools";
import { createServer } from "../../../src/server";
import { SAVE_REPORT_SQL, buildReport, pageCount, readPage, type Period } from "../../../src/reports";
import type { CompanyEventsStub } from "../../../src/company-events";
import { SubscriptionBook } from "../../../src/subscription-book";
import type { UserStateStub } from "../../../src/user-state";
import { settingsStore } from "../../../src/settings";
import { tenantKey, type TenantContext } from "../../../src/tenant";

const sharedUrl = process.env.DATABASE_URL;
const dedicatedUrl = process.env.DATABASE_URL_ENTERPRISE;
if (!sharedUrl || !dedicatedUrl) {
  throw new Error(
    "The cross-tenant suite needs two real databases: set DATABASE_URL and DATABASE_URL_ENTERPRISE (OWNER strings of the dev branches) in .dev.vars, then run npm run db:migrate:all.",
  );
}
if (sharedUrl === dedicatedUrl) throw new Error("DATABASE_URL_ENTERPRISE must be a different database from DATABASE_URL.");

const A = "xt-ayesha";
const B = "xt-bilal";
const C = "xt-carl";
// A test-only binding name, so a real company on HYPERDRIVE_ENTERPRISE in the
// same dev databases is not disturbed.
const BINDING = "HYPERDRIVE_XTEST";
const SECRET = /rival|secret|SO-9001/i;
// Real databases over the internet: allow more than production's 3 seconds.
const PATIENT_MS = 30_000;

const owner = { shared: new pg.Client({ connectionString: sharedUrl }), dedicated: new pg.Client({ connectionString: dedicatedUrl }) };

// A Db that logs in and then becomes the Worker's role, like Hyperdrive does.
const asConnector = (url: string): SharedDb =>
  tenantDb(async () => {
    const client = new pg.Client({ connectionString: url });
    await client.connect();
    await client.query("SET ROLE app_connector");
    return {
      conn: { query: async (text: string, params?: unknown[]) => ({ rows: (await client.query(text, params)).rows as Row[] }) },
      release: () => client.end(),
    };
  }, PATIENT_MS);
const databases: Databases = { shared: asConnector(sharedUrl), dedicated: { [BINDING]: asConnector(dedicatedUrl) } };

// The little of Workers KV that the router and settings use.
const store = new Map<string, string>();
const kv = {
  get: async (key: string, type?: string) => {
    const value = store.get(key);
    return value === undefined ? null : type === "json" ? JSON.parse(value) : value;
  },
  put: async (key: string, value: string) => void store.set(key, value),
  delete: async (key: string) => void store.delete(key),
} as unknown as KVNamespace;

const noMembers: Members = {
  list: async () => [],
  myCompanies: async () => [],
  invite: async () => {
    throw new Error("not part of this suite");
  },
  remove: async () => {
    throw new Error("not part of this suite");
  },
};

// This suite runs in Node, where there are no Durable Objects (they have their
// own tests). This stand-in always lets writes through and hands every company a
// draft that holds B's secret customer and product ids: the worst case. The
// database must still show nothing of B.
const foreignDraft = { id: "xt-foreign", customerId: 5000, lines: [{ productId: 5000, quantity: 1 }], updatedAt: Date.now(), submitting: false };
const userState = {
  takeWriteSlot: async () => ({ allowed: true }),
  getDraft: async () => ({ draft: foreignDraft, lastSubmitted: null }),
  beginSubmit: async () => ({ kind: "ready", draft: foreignDraft }),
  releaseSubmit: async () => undefined,
} as unknown as UserStateStub;

// Step 13: report runs are not started here (the Workflow is tested in
// test/reports.test.ts); a run looked up by id is simply "not running".
// Step 14: events and terminations are RECORDED, so a test can prove that
// another company's call never reached a run.
const touched: { id: string; what: string }[] = [];
const noRuns: ReportRuns = {
  create: async () => undefined,
  get: async (id: string) => ({
    status: async () => ({ status: "unknown" }),
    sendEvent: async (event: { type: string }) => void touched.push({ id, what: event.type }),
    terminate: async () => void touched.push({ id, what: "terminate" }),
  }),
};
const YEAR_2026: Period = { fromMonth: "2026-01", months: 12 };
const readAll = (query: Parameters<Parameters<Db["forTenant"]>[1]>[0], org: string, period: Period) =>
  Promise.all(Array.from({ length: pageCount(period) }, (_, i) => readPage(query, org, period, i + 1)));

// Step 15: the event wake-ups are recorded, and each company has its OWN
// subscription book, like the Durable Object named from the company id.
const wakes: { orgId: string }[] = [];
const books = new Map<string, SubscriptionBook>();
const bookOf = (orgId: string) => books.get(orgId) ?? books.set(orgId, new SubscriptionBook(new Map2())).get(orgId)!;
class Map2 {
  private m = new Map<string, unknown>();
  get<T>(k: string) { return this.m.get(k) as T | undefined; }
  put(k: string, v: unknown) { this.m.set(k, v); }
  delete(k: string) { return this.m.delete(k); }
  list<T>(o: { prefix: string }) { return [...this.m].filter(([k]) => k.startsWith(o.prefix)) as [string, T][]; }
}
const eventServices = (orgId: string) => ({
  queue: { send: async () => void wakes.push({ orgId }) },
  company: bookOf(orgId) as unknown as CompanyEventsStub,
  // A friendly endpoint: it echoes the verification challenge back.
  send: async (_url: string, init: RequestInit) => new Response(JSON.stringify({ challenge: (JSON.parse(String(init.body)) as { challenge?: string }).challenge }), { status: 200 }),
});

// Anything of the rival companies in a report.
const SECRET_NAME = /Rival Secret/;

async function context(orgId: string, role: "admin" | "member" = "admin") {
  const route = await resolveRoute(orgId, databases, kv);
  const who: TenantContext = { orgId, userId: `user-${orgId}`, role, tier: route.tier, requestId: "xt" };
  return { route, who };
}

// One MCP request, handled by the real server for that company.
async function mcp(orgId: string, method: string, params: Record<string, unknown>, name: string, role: "admin" | "member" = "admin", extensions: Record<string, unknown> = {}) {
  const { route, who } = await context(orgId, role);
  const handler = createMcpHandler(() => createServer(route.db, who, { members: noMembers, settings: settingsStore(kv, who), embedder: testLexicon(), userState, imports: { sendBatch: async () => undefined }, reports: noRuns, events: eventServices(orgId), audit: async () => undefined, waitUntil: () => undefined, billing: openBilling(who), confirm: confirmations(confirmCodec("cross-tenant-test-secret-cross-tenant-test-secret", who)) }));
  const response = await handler.fetch(
    new Request("https://example.com/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": "2026-07-28",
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
            "io.modelcontextprotocol/protocolVersion": "2026-07-28",
            "io.modelcontextprotocol/clientInfo": { name: "cross-tenant", version: "1.0.0" },
            "io.modelcontextprotocol/clientCapabilities": { extensions },
          },
        },
      }),
    }),
  );
  return (await response.json()) as { result?: any; error?: { code: number; message: string } };
}
type ToolReply = { isError?: boolean; content: { text: string }[]; structuredContent?: any };
// Both say "yes" when a destructive tool asks to confirm (test/confirm-helper.ts).
const tool = (orgId: string, name: string, args: Record<string, unknown> = {}) =>
  saidYes(async (a) => (await mcp(orgId, "tools/call", { name, arguments: a }, name)).result as ToolReply, args);
const toolAs = (orgId: string, role: "admin" | "member", name: string, args: Record<string, unknown> = {}) =>
  saidYes(async (a) => (await mcp(orgId, "tools/call", { name, arguments: a }, name, role)).result as ToolReply, args);
// Step 14: a client that supports the Tasks extension, and the three task methods.
const TASKS = { "io.modelcontextprotocol/tasks": {} };
const taskCall = (orgId: string, method: "tasks/get" | "tasks/update" | "tasks/cancel", taskId: string, extra: Record<string, unknown> = {}, role: "admin" | "member" = "admin") =>
  mcp(orgId, method, { taskId, ...extra }, taskId, role, TASKS);
const readOrder = (orgId: string, number: string) => mcp(orgId, "resources/read", { uri: `stockroom://orders/${number}` }, `stockroom://orders/${number}`);

const TABLES = ["audit_log", "event_outbox", "event_counters", "sales_reports", "import_rows", "imports", "policy_passages", "policy_documents", "order_items", "orders", "order_counters", "products", "customers", "categories", "company_settings", "company_playbook", "tenants", "staging.flat_sales"];
async function cleanUp() {
  for (const client of [owner.shared, owner.dedicated]) {
    for (const table of TABLES) await client.query(`DELETE FROM ${table} WHERE org_id = ANY($1)`, [[A, B, C]]);
  }
}
async function rival(client: pg.Client, org: string) {
  await client.query(`INSERT INTO categories (org_id, category_id, name) VALUES ($1, 5000, 'Rival Secret Category')`, [org]);
  await client.query(`INSERT INTO products (org_id, product_id, category_id, name, list_price) VALUES ($1, 5000, 5000, 'Rival Secret Product', 999)`, [org]);
  await client.query(`INSERT INTO customers (org_id, customer_id, name, email, city) VALUES ($1, 5000, 'Rival Secret Traders', 'secret@rival.example', 'Rivaltown')`, [org]);
  await client.query(`INSERT INTO orders (org_id, order_id, customer_id, order_date) VALUES ($1, 'SO-9001', 5000, '2026-06-15')`, [org]);
  await client.query(`INSERT INTO order_items (org_id, order_id, line_no, product_id, quantity, unit_price) VALUES ($1, 'SO-9001', 1, 5000, 7, 999)`, [org]);
}
const copy = (client: pg.Client, org: string) => copyDemoData(async (text, params) => (await client.query(text, params)).rowCount ?? 0, org);

beforeAll(async () => {
  vi.spyOn(console, "log").mockImplementation(() => undefined); // one line per tool call
  await owner.shared.connect();
  await owner.dedicated.connect();
  await cleanUp();
  await copy(owner.shared, A);
  await rival(owner.shared, C);
  await copy(owner.dedicated, B);
  await rival(owner.dedicated, B);
  // The same code `npm run tenants:set` runs.
  await setTenant({ shared: owner.shared, dedicated: async () => owner.dedicated }, B, { tier: "enterprise", binding: BINDING });
}, 120_000);
afterAll(async () => {
  await cleanUp();
  await owner.shared.end();
  await owner.dedicated.end();
}, 120_000);

describe("two databases, one server", () => {
  it("A is routed to the shared database and B to its dedicated one", async () => {
    expect((await context(A)).route.tier).toBe("shared");
    expect((await context(B)).route.tier).toBe("enterprise");
  });

  it("positive control: B really sees its own secret rows (so 'A sees none' means something)", async () => {
    const found = await tool(B, "find_customers_and_products", { text: "rival" });
    expect(found.content[0]!.text).toContain("Rival Secret Traders");
    expect((await readOrder(B, "SO-9001")).result.contents[0].text).toContain("Rival Secret Product");
  });

  it("B's rows are not in the shared database at all", async () => {
    const { rows } = await owner.shared.query("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [B]);
    expect(rows[0].n).toBe(0);
  });
});

describe("company A tries every tool and the resource", () => {
  const attempts: Array<[string, Record<string, unknown>]> = [
    ["describe_schema", {}],
    ["answer_business_question", { question: "top_products", period: "all_time", limit: 20 }],
    ["answer_business_question", { question: "best_customers", period: "all_time", limit: 20 }],
    ["compare_designs", { topic: "customer_cities" }],
    ["get_sales_summary", { group_by: "product", period: "all_time", top: 25 }],
    ["get_sales_summary", { group_by: "customer", period: "all_time", top: 25 }],
    ["list_orders", { month: undefined, limit: 50 }],
    ["list_orders", { customer_id: 5000 }],
    ["get_order", { order_number: "SO-9001" }],
    ["list_orders", { product_id: 5000 }],
    ["find_customers_and_products", { text: "rival" }],
    ["find_customers_and_products", { text: "secret" }],
    ["get_company_settings", {}],
    ["get_company_settings", { org_id: B }],
    ["list_orders", { org_id: B, orgId: C }],
    // Step 11: the draft tools, with B's ids given and already in the draft.
    ["add_to_draft", { customer_id: 5000, lines: [{ product_id: 5000, quantity: 1 }] }],
    ["view_draft", {}],
    ["submit_draft", {}],
  ];

  it("no answer ever contains anything of B or C", async () => {
    for (const [name, args] of attempts) {
      const result = await tool(A, name, args);
      expect(result, name).toBeTruthy();
      // The lookup repeats the searched word; the rows must still be empty.
      if (name === "find_customers_and_products") expect(result.structuredContent).toEqual({ customers: [], products: [] });
      else expect(JSON.stringify(result), `${name} ${JSON.stringify(args)}`).not.toMatch(SECRET);
    }
  }, 180_000);

  it("a guessed order number reads exactly like a number that exists nowhere", async () => {
    const theirs = await readOrder(A, "SO-9001"); // exists for B and for C
    const nobody = await readOrder(A, "SO-9999");
    expect(theirs.error?.message).toBeTruthy();
    expect(theirs.error?.message).toBe(nobody.error?.message);
    const asked = await tool(A, "get_order", { order_number: "SO-9001" });
    expect(asked.isError).toBe(true);
    expect(asked.content).toEqual((await tool(A, "get_order", { order_number: "SO-9999" })).content);
    expect((await tool(B, "get_order", { order_number: "SO-9001" })).structuredContent.customer).toBe("Rival Secret Traders");
  });

  it("create_order with B's customer or product id is 'not found', and nothing is written anywhere", async () => {
    const count = async () => [
      (await owner.shared.query("SELECT count(*)::int AS n FROM orders WHERE org_id = ANY($1)", [[A, C]])).rows[0].n,
      (await owner.dedicated.query("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [B])).rows[0].n,
    ];
    const before = await count();
    const customer = await tool(A, "create_order", { customer_id: 5000, lines: [{ product_id: 1, quantity: 1 }] });
    const product = await tool(A, "create_order", { customer_id: 1, lines: [{ product_id: 5000, quantity: 1 }] });
    expect(customer.content[0]!.text).toContain("No customer with id 5000");
    expect(product.content[0]!.text).toContain("No product with id 5000");
    expect(await count()).toEqual(before);
  });

  it("new orders land in the company's own database only", async () => {
    const mine = await tool(B, "create_order", { customer_id: 1, lines: [{ product_id: 1, quantity: 1 }] });
    expect(mine.isError, mine.content[0]?.text).toBeFalsy();
    const id = mine.structuredContent.order_id;
    const where = async (client: pg.Client, org: string) => (await client.query("SELECT 1 FROM orders WHERE org_id = $1 AND order_id = $2", [org, id])).rowCount;
    expect(await where(owner.dedicated, B)).toBe(1);
    expect(await where(owner.shared, B)).toBe(0);
  });
});

describe("row-level security, with the company filter removed", () => {
  const run = (db: Db, org: string, sql: string) => db.forTenant(org, (query) => query(sql, []));

  it("a query with no WHERE org_id still returns only the current company's rows", async () => {
    for (const table of ["orders", "order_items", "customers", "products", "categories", "company_settings", "company_playbook", "tenants", "staging.flat_sales"]) {
      const rows = await run((await context(A)).route.db, A, `SELECT DISTINCT org_id FROM ${table}`);
      expect(rows.every((r) => r.org_id === A), table).toBe(true);
    }
    expect(await run((await context(A)).route.db, A, "SELECT 1 FROM orders WHERE order_id = 'SO-9001'")).toEqual([]);
  });

  it("the dedicated database guards itself the same way", async () => {
    expect(await run(asConnector(dedicatedUrl), A, "SELECT org_id FROM orders")).toEqual([]);
  });

  it("the Worker's role cannot move a company to another database", async () => {
    const db = (await context(A)).route.db;
    await expect(run(db, A, `INSERT INTO tenants (org_id, tier, db_binding) VALUES ('${A}', 'enterprise', 'HYPERDRIVE_EVIL')`)).rejects.toThrow(/permission denied/);
    await expect(run(db, A, "UPDATE tenants SET tier = 'shared'")).rejects.toThrow(/permission denied/);
  });
});

describe("settings and limits per company", () => {
  it("A's settings change nothing for B, and the daily order limit is A's own", async () => {
    store.clear();
    const saved = await tool(A, "update_company_settings", { currency: "USD", daily_order_limit: 1, sales_threshold: 1000000 });
    expect(saved.structuredContent).toMatchObject({ currency: "USD", daily_order_limit: 1, fiscal_year_start_month: 1 });
    expect((await tool(B, "get_company_settings")).structuredContent.currency).toBe("PKR");
    expect(store.get(tenantKey({ orgId: B }, "settings"))).not.toContain("USD");
    // A second change keeps what it does not name.
    expect((await tool(A, "update_company_settings", { fiscal_year_start_month: 7 })).structuredContent).toMatchObject({ currency: "USD", fiscal_year_start_month: 7 });

    const order = { customer_id: 1, lines: [{ product_id: 1, quantity: 1 }] };
    const first = await tool(A, "create_order", order);
    expect(first.isError, first.content[0]?.text).toBeFalsy();
    const second = await tool(A, "create_order", order);
    expect(second.content[0]!.text).toContain("limit of 1 new orders per day");
    // The refused order used up no number.
    await tool(A, "update_company_settings", { daily_order_limit: 5 });
    const third = await tool(A, "create_order", order);
    expect(Number(third.structuredContent.order_id.slice(3))).toBe(Number(first.structuredContent.order_id.slice(3)) + 1);

    const summary = await tool(A, "get_sales_summary", { group_by: "product", period: "this_fiscal_year" });
    expect(summary.structuredContent.currency).toBe("USD");
    expect(summary.structuredContent.rows.some((r: { below_threshold?: boolean }) => r.below_threshold)).toBe(true);
  });
});

describe("each company's playbook (step 10), on real Postgres", () => {
  const uri = "skill://company-playbook/SKILL.md";
  const text = async (org: string) => (await mcp(org, "resources/read", { uri }, uri)).result.contents[0].text as string;
  const digest = async (org: string) => (await mcp(org, "skills/get", { uri }, uri)).result.skill.resources[0].digest as string;

  it("B's playbook is saved and read by B only, through the skill and the tool", async () => {
    const before = await digest(A);
    const saved = await tool(B, "update_company_playbook", { monthly_revenue_target: 5000, sign_off_steps: ["Rival Secret sign-off"] });
    expect(saved.isError, saved.content[0]?.text).toBeFalsy();
    expect(await text(B)).toContain("Rival Secret sign-off");
    expect(await text(A)).not.toContain("Rival Secret");
    const listed = await mcp(A, "skills/list", {}, "");
    expect(listed.result.skills).toHaveLength(3);
    expect(JSON.stringify(listed)).not.toContain(await digest(B));
    expect((await tool(A, "get_company_playbook")).content[0]!.text).not.toContain("Rival Secret");
    expect(await digest(A)).toBe(before);
  });

  it("a change keeps the parts it does not name, and changes the digest", async () => {
    await tool(A, "update_company_playbook", { product_terms: [{ term: "peti", meaning: "A carton of 12" }], monthly_order_target: 40 });
    const first = await digest(A);
    const saved = await tool(A, "update_company_playbook", { monthly_revenue_target: 1234.5 });
    expect(saved.structuredContent).toEqual({ monthly_revenue_target: 1234.5, monthly_order_target: 40, product_terms: [{ term: "peti", meaning: "A carton of 12" }], sign_off_steps: [] });
    expect(await digest(A)).not.toBe(first);
  });

  it("the database itself refuses an oversized playbook", async () => {
    const nine = JSON.stringify(Array.from({ length: 9 }, () => "step"));
    await expect(owner.shared.query("UPDATE company_playbook SET sign_off_steps = $2 WHERE org_id = $1", [A, nine])).rejects.toThrow(/check constraint/);
  });
});

describe("moving a company between tiers", () => {
  it("is refused while it would leave orders behind", async () => {
    await expect(setTenant({ shared: owner.shared, dedicated: async () => owner.dedicated }, B, { tier: "shared" })).rejects.toThrow(/order\(s\)/);
    await expect(setTenant({ shared: owner.shared, dedicated: async () => owner.dedicated }, A, { tier: "enterprise", binding: BINDING })).rejects.toThrow(/order\(s\)/);
  });

  it("two companies cannot share one dedicated database", async () => {
    await expect(setTenant({ shared: owner.shared, dedicated: async () => owner.dedicated }, "xt-nobody", { tier: "enterprise", binding: BINDING })).rejects.toThrow(/duplicate key/);
    await owner.dedicated.query("DELETE FROM tenants WHERE org_id = 'xt-nobody'");
  });
});


// ---------------------------------------------------------------------------
// STEP 08: search by meaning. Same pattern as above: three companies, A and C
// in the shared database and B in its own. The documents, the passages and the
// vectors are written by the real tools, with the offline test embedder.
// ---------------------------------------------------------------------------
describe("search by meaning never mixes companies", () => {
  const RULE_A = "1. No salesperson may give a discount of more than 10 percent.\n2. Orders of 100,000 PKR or more get 3 percent off.";
  const RULE_B = "1. Account managers may give up to 15 percent discount, and the secret rival tariff applies to the enterprise rival.\n2. A purchase order needs a contract number.";
  const RULE_C = "1. Rival secret rule: the rival gets 90 percent discount on every order.";
  // A question copied word for word from another company's rule: the strongest
  // possible match for THAT company's passage.
  const QUESTION_FROM_B = "Account managers may give up to 15 percent discount, and the secret rival tariff applies to the enterprise rival.";
  const QUESTION_FROM_C = "Rival secret rule: the rival gets 90 percent discount on every order.";

  const embedProducts = async (client: pg.Client, org: string) => {
    const products = (await client.query("SELECT product_id, name, description FROM products WHERE org_id = $1 AND description IS NOT NULL", [org])).rows;
    const vectors = await testLexicon().embed(products.map((p) => `${p.name}. ${p.description}`));
    for (const [i, p] of products.entries()) {
      await client.query("UPDATE products SET description_embedding = $3::vector, description_model = 'test-lexicon' WHERE org_id = $1 AND product_id = $2", [org, p.product_id, toVectorLiteral(vectors[i]!)]);
    }
  };

  beforeAll(async () => {
    // Real tools write the policies, each company into its own database.
    for (const [org, text] of [[A, RULE_A], [B, RULE_B], [C, RULE_C]] as const) {
      const saved = await tool(org, "add_policy_document", { documentId: "discounts", title: "Discounts", text });
      expect(saved.isError, saved.content[0]?.text).toBeFalsy();
    }
    // Rival's product has a description too, and everyone's products are embedded.
    await owner.shared.query("UPDATE products SET description = 'A secret rival product made only for the rival.' WHERE org_id = $1 AND product_id = 5000", [C]);
    await owner.dedicated.query("UPDATE products SET description = 'A secret rival product made only for the rival.' WHERE org_id = $1 AND product_id = 5000", [B]);
    for (const [client, org] of [[owner.shared, A], [owner.shared, C], [owner.dedicated, B]] as const) await embedProducts(client, org);
  }, 180_000);

  it("positive control: each company finds its own rule (so 'A finds none of theirs' means something)", async () => {
    const b = await tool(B, "search_sales_policy", { question: QUESTION_FROM_B });
    expect(b.structuredContent.abstained).toBe(false);
    expect(b.structuredContent.passages[0].text).toContain("15 percent");
    const c = await tool(C, "search_sales_policy", { question: QUESTION_FROM_C });
    expect(c.structuredContent.passages[0].text).toContain("90 percent");
    const a = await tool(A, "search_sales_policy", { question: "what is the maximum discount a salesperson may give?" });
    expect(a.structuredContent.passages[0].text).toContain("10 percent");
  }, 120_000);

  it("a question copied word for word from another company's rule finds none of that company's text", async () => {
    for (const question of [QUESTION_FROM_B, QUESTION_FROM_C]) {
      const res = await tool(A, "search_sales_policy", { question });
      expect(JSON.stringify(res), question).not.toMatch(/15 percent|90 percent|secret|rival|contract number/i);
    }
    // ...and the shared-database neighbour C cannot read A's, nor B's.
    const fromA = await tool(C, "search_sales_policy", { question: "No salesperson may give a discount of more than 10 percent." });
    expect(JSON.stringify(fromA)).not.toMatch(/10 percent|salesperson/i);
  }, 120_000);

  it("find_products never returns another company's product, even for its exact description", async () => {
    const asA = await tool(A, "find_products", { description: "A secret rival product made only for the rival." });
    expect(JSON.stringify(asA)).not.toMatch(SECRET);
    const asB = await tool(B, "find_products", { description: "A secret rival product made only for the rival." });
    expect(asB.structuredContent.products[0].name).toBe("Rival Secret Product"); // positive control
    const asC = await tool(C, "find_products", { description: "parboiled sella rice in a 5 kg bag" });
    expect(JSON.stringify(asC)).not.toMatch(/Sella Rice/); // A's catalog is invisible to C
    const mine = await tool(A, "find_products", { description: "parboiled sella rice in a 5 kg bag" });
    expect(mine.structuredContent.products[0].sku).toBe("RICE-SEL-5KG");
    // The exact-code lookup is company-scoped too: A and B have this code, C does not.
    const byCode = await tool(A, "find_products", { description: "RICE-SEL-5KG" });
    expect(byCode.structuredContent.products[0]).toMatchObject({ sku: "RICE-SEL-5KG", matched_by: "code" });
    expect((await tool(B, "find_products", { description: "RICE-SEL-5KG" })).structuredContent.products[0]).toMatchObject({ sku: "RICE-SEL-5KG", matched_by: "code" });
    expect(JSON.stringify(await tool(C, "find_products", { description: "RICE-SEL-5KG" }))).not.toMatch(/RICE-SEL-5KG|Sella/);
  }, 120_000);

  it("replacing A's 'discounts' document leaves C's document with the same id untouched (same table, same database)", async () => {
    const replaced = await tool(A, "add_policy_document", { documentId: "discounts", text: "1. Discounts are now at most 5 percent." });
    expect(replaced.structuredContent.version).toBe(2);
    const { rows } = await owner.shared.query("SELECT org_id, version, (SELECT count(*)::int FROM policy_passages p WHERE p.org_id = d.org_id AND p.document_id = d.document_id) AS passages FROM policy_documents d WHERE document_id = 'discounts' AND org_id = ANY($1) ORDER BY org_id", [[A, C]]);
    expect(rows).toEqual([
      { org_id: A, version: 2, passages: 1 },
      { org_id: C, version: 1, passages: 1 },
    ]);
    // B's dedicated database never saw A's write.
    expect((await owner.dedicated.query("SELECT version FROM policy_documents WHERE org_id = $1", [B])).rows).toEqual([{ version: 1 }]);
  }, 120_000);

  it("a member cannot add or replace a document, and nothing changes", async () => {
    const before = (await owner.shared.query("SELECT version FROM policy_documents WHERE org_id = $1 AND document_id = 'discounts'", [A])).rows;
    const res = await toolAs(A, "member", "add_policy_document", { documentId: "discounts", text: "1. Everything is free." });
    expect(res.isError).toBe(true);
    expect(res.content[0]!.text).toMatch(/403 Forbidden/);
    expect((await owner.shared.query("SELECT version FROM policy_documents WHERE org_id = $1 AND document_id = 'discounts'", [A])).rows).toEqual(before);
    // A member can still SEARCH.
    const search = await toolAs(A, "member", "search_sales_policy", { question: "what is the maximum discount?" });
    expect(search.isError).toBeFalsy();
  }, 120_000);
});

// ---------------------------------------------------------------------------
// STEP 11: one draft becomes at most one order, on real Postgres. This is the
// part the Worker tests' fake database can't prove: the lock, the unique index
// and that a draft id means nothing outside its own company.
// ---------------------------------------------------------------------------
describe("year-end reports (step 13) never mix companies", () => {
  // The run itself is tested with the real Workflows engine in
  // test/reports.test.ts. Here: the same report SQL and tools, on the two
  // REAL databases, through the tenant router.
  it("B's report is saved in B's own database, and A can neither see nor approve it", async () => {
    const started = await tool(B, "start_sales_report", { year: 2026 });
    expect(started.isError, started.content[0]!.text).toBeFalsy();
    const id = started.structuredContent.report_id as string;
    // In B's dedicated database, not in the shared one.
    expect((await owner.dedicated.query("SELECT count(*)::int AS n FROM sales_reports WHERE org_id = $1 AND report_id = $2", [B, id])).rows[0].n).toBe(1);
    expect((await owner.shared.query("SELECT count(*)::int AS n FROM sales_reports WHERE report_id = $1", [id])).rows[0].n).toBe(0);

    // The Workflow's reads and its save, run as B through the router. Positive
    // control: B's quarterly pages DO hold B's secret customer and product.
    const { route } = await context(B);
    const pages = await route.db.forTenant(B, (query) => readAll(query, B, YEAR_2026));
    expect(JSON.stringify(pages)).toMatch(SECRET_NAME);
    const report = buildReport(YEAR_2026, pages);
    await route.db.forTenant(B, (query) => query(SAVE_REPORT_SQL, [B, id, JSON.stringify(report)]));
    expect((await tool(B, "get_report_status", { report_id: id })).structuredContent).toMatchObject({ status: "awaiting_approval", report: { total_revenue: report.total_revenue } });

    // A, with B's run id: the same "not found" as a made-up id, and nothing changes.
    for (const name of ["get_report_status", "approve_report"]) {
      const result = await tool(A, name, { report_id: id });
      expect(result.isError, name).toBe(true);
      expect(result.content[0]!.text, name).toContain("No report with that id in your company");
    }
    const latestOfA = await tool(A, "get_report_status", {});
    expect(JSON.stringify(latestOfA)).not.toMatch(SECRET_NAME);
    expect((await owner.dedicated.query("SELECT status FROM sales_reports WHERE org_id = $1 AND report_id = $2", [B, id])).rows[0].status).toBe("awaiting_approval");

    // A's own report, read through A's route, holds nothing of B or C.
    const a = await context(A);
    const aPages = await a.route.db.forTenant(A, (query) => readAll(query, A, YEAR_2026));
    expect(JSON.stringify(aPages)).not.toMatch(SECRET_NAME);
  });

  // Step 14: the same report as an MCP TASK. A has B's task id (the worst
  // case: it leaked). Every task method, and the fallback tools, must answer
  // exactly as for an id that never existed, and must not touch B's run.
  it("B's task: A's tasks/get, tasks/update, tasks/cancel and the fallback tools all say 'unknown', and B's run is never touched", async () => {
    const started = await mcp(B, "tools/call", { name: "generate_sales_report", arguments: { months: 18, from_month: "2025-07" } }, "generate_sales_report", "admin", TASKS);
    expect(started.result?.resultType, JSON.stringify(started)).toBe("task");
    const id = started.result.taskId as string;
    // The task handle IS B's report row, in B's dedicated database.
    expect((await owner.dedicated.query("SELECT months FROM sales_reports WHERE org_id = $1 AND report_id = $2", [B, id])).rows[0].months).toBe(18);
    // B itself can read its task (positive control).
    expect((await taskCall(B, "tasks/get", id)).result).toMatchObject({ taskId: id, status: "working" });

    touched.length = 0;
    const neverExisted = await taskCall(A, "tasks/get", crypto.randomUUID());
    expect(neverExisted.error?.message).toContain("Unknown task");
    for (const method of ["tasks/get", "tasks/update", "tasks/cancel"] as const) {
      const extra = method === "tasks/update" ? { inputResponses: { confirm_size: { action: "accept", content: { run: true } } } } : {};
      const answer = await taskCall(A, method, id, extra);
      expect(answer.result, method).toBeUndefined();
      // Same code and words as an id that never existed: nothing to tell them apart.
      expect(answer.error, method).toEqual(neverExisted.error);
      expect(JSON.stringify(answer), method).not.toMatch(SECRET);
    }
    for (const name of ["cancel_report", "confirm_report_size"]) {
      const result = await tool(A, name, { report_id: id, ...(name === "confirm_report_size" ? { run: true } : {}) });
      expect(result.isError, name).toBe(true);
      expect(result.content[0]!.text, name).toContain("No report with that id in your company");
    }
    expect(touched).toEqual([]);
    expect((await owner.dedicated.query("SELECT status FROM sales_reports WHERE org_id = $1 AND report_id = $2", [B, id])).rows[0].status).toBe("running");

    // B cancels its own task: the row says cancelled and its run is terminated.
    expect((await taskCall(B, "tasks/cancel", id)).result).toMatchObject({ resultType: "complete" });
    expect(touched).toEqual([{ id, what: "terminate" }]);
    expect((await taskCall(B, "tasks/get", id)).result).toMatchObject({ taskId: id, status: "cancelled" });
  });
});

describe("business events (step 15) never mix companies", () => {
  const EVENTS = { "io.modelcontextprotocol/events": {} };
  const poll = (org: string, cursor: string | null, name = "order.created") => mcp(org, "events/poll", { name, cursor }, name, "admin", EVENTS);
  const WEBHOOK = { mode: "webhook", url: "https://hooks.example-client.com/x", secret: `whsec_${btoa("s".repeat(32))}` };
  // B (enterprise, its own database) and C (shared, beside A) each place an order.
  const place = async (org: string, customer: number, product: number) => {
    const { route } = await context(org);
    return route.db.forTenant(org, (query) => orderFromDraft(query, org, `user-${org}`, { draftId: `xt-ev-${org}`, customerId: customer, orderDate: "2026-12-09", lines: [{ productId: product, quantity: 1 }] }));
  };

  it("positive control: B's order wrote B's event, in B's own database, naming B's customer", async () => {
    const saved = await place(B, 5000, 5000);
    const own = await poll(B, "e0");
    // (Earlier tests in this suite may have placed orders for B too: look for THIS one.)
    const mine = own.result.events.find((e: { data: { order_id: string } }) => e.data.order_id === saved.order.order_id);
    expect(mine.data).toMatchObject({ customer: "Rival Secret Traders" });
    expect((await owner.dedicated.query("SELECT count(*)::int AS n FROM event_outbox WHERE org_id = $1", [B])).rows[0].n).toBe(own.result.events.length);
    // Not in the shared database at all.
    expect((await owner.shared.query("SELECT count(*)::int AS n FROM event_outbox WHERE org_id = $1", [B])).rows[0].n).toBe(0);
  }, 120_000);

  it("A (same shared database as C) polls and lists, with every cursor it can think of, and sees only its own events", async () => {
    await place(C, 5000, 5000); // C's event sits in the shared database, next to A's rows
    expect((await owner.shared.query("SELECT count(*)::int AS n FROM event_outbox WHERE org_id = $1", [C])).rows[0].n).toBe(1);
    const aOrders = new Set((await owner.shared.query("SELECT order_id FROM orders WHERE org_id = $1", [A])).rows.map((r) => r.order_id as string));
    const aEvents = (await owner.shared.query("SELECT count(*)::int AS n FROM event_outbox WHERE org_id = $1 AND name = 'order.created'", [A])).rows[0].n;
    for (const cursor of ["e0", "e1", "e2", "e999"]) {
      const answer = await poll(A, cursor);
      expect(answer.error, cursor).toBeUndefined();
      expect(JSON.stringify(answer), cursor).not.toMatch(SECRET);
      // Whatever A gets back is A's own: every event names an order that is in A's company.
      for (const e of answer.result.events) expect(aOrders.has(e.data.order_id), `${cursor}: ${e.data.order_id}`).toBe(true);
    }
    expect((await poll(A, "e0")).result.events).toHaveLength(aEvents);
    const recent = await tool(A, "list_recent_events", { limit: 20 });
    expect(JSON.stringify(recent)).not.toMatch(SECRET);
    // C sees its own (positive control), and only its own.
    const c = await poll(C, "e0");
    expect(c.result.events).toHaveLength(1);
    expect(c.result.events[0].data.customer).toBe("Rival Secret Traders");
  }, 120_000);

  it("arguments cannot name another company: a company or user id is refused as an unknown argument", async () => {
    for (const args of [{ org_id: B }, { orgId: C }, { userId: "user-xt-bilal" }]) {
      const answer = await mcp(A, "events/poll", { name: "order.created", arguments: args, cursor: null }, "order.created", "admin", EVENTS);
      expect(answer.error, JSON.stringify(args)).toMatchObject({ code: -32602 });
    }
    const recent = await tool(A, "list_recent_events", { org_id: B, limit: 5 });
    expect(JSON.stringify(recent)).not.toMatch(SECRET);
  });

  it("A's own order writes an event for A only, even though its draft held B's ids", async () => {
    const before = (await owner.shared.query("SELECT count(*)::int AS n FROM event_outbox WHERE org_id = $1", [A])).rows[0].n;
    const wakesBefore = wakes.length;
    const refused = await tool(A, "submit_draft", {}); // the stand-in draft names B's secret customer: refused
    expect(refused.isError).toBe(true);
    expect((await owner.shared.query("SELECT count(*)::int AS n FROM event_outbox WHERE org_id = $1", [A])).rows[0].n).toBe(before);
    // A refused order announces nothing: no new wake-up, for anyone.
    expect(wakes.length).toBe(wakesBefore);
  });

  it("webhook subscriptions are kept per company: B's subscription is not in A's book, and A cannot remove it", async () => {
    const sub = await mcp(B, "events/subscribe", { name: "order.created", arguments: {}, delivery: WEBHOOK }, "order.created", "admin", EVENTS);
    expect(sub.error, JSON.stringify(sub)).toBeUndefined();
    expect(bookOf(B).subscriptions().map((x) => x.id)).toEqual([sub.result.id]);
    expect(bookOf(A).subscriptions()).toEqual([]);
    // A names the same URL and event: its id is derived from A's company and user, so it is a different id.
    await mcp(A, "events/unsubscribe", { name: "order.created", arguments: {}, delivery: { url: WEBHOOK.url } }, "order.created", "admin", EVENTS);
    expect(bookOf(B).subscriptions()).toHaveLength(1);
    const aSub = await mcp(A, "events/subscribe", { name: "order.created", arguments: {}, delivery: WEBHOOK }, "order.created", "admin", EVENTS);
    expect(aSub.result.id).not.toBe(sub.result.id);
    // The secret never leaves the book.
    expect(JSON.stringify(sub)).not.toContain("whsec_");
  });

  it("the outbox is under forced row-level security: with no company set, even a query for B's rows finds none", async () => {
    const client = new pg.Client({ connectionString: sharedUrl });
    await client.connect();
    try {
      await client.query("SET ROLE app_connector");
      expect((await client.query("SELECT * FROM event_outbox")).rows).toEqual([]);
      await client.query("BEGIN");
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [A]);
      expect((await client.query("SELECT * FROM event_outbox WHERE org_id = $1", [C])).rows).toEqual([]);
      await client.query("ROLLBACK");
    } finally {
      await client.end();
    }
  });
});

describe("submit_draft's order is created exactly once", () => {
  const order = (draftId: string) => ({ draftId, customerId: 5000, orderDate: "2026-12-08", lines: [{ productId: 5000, quantity: 2 }] });
  const submit = async (org: string, draftId: string) =>
    (await context(org)).route.db.forTenant(org, (query) => orderFromDraft(query, org, `user-${org}`, order(draftId)));
  const count = async (client: pg.Client, org: string, draftId: string) =>
    (await client.query("SELECT count(*)::int AS n FROM orders WHERE org_id = $1 AND draft_id = $2", [org, draftId])).rows[0].n;

  it("returns the same order for the same draft, even when two submits run at the same moment", async () => {
    const [first, second] = await Promise.all([submit(C, "xt-draft-1"), submit(C, "xt-draft-1")]);
    expect(first.order.order_id).toBe(second.order.order_id);
    expect([first.alreadySaved, second.alreadySaved].sort()).toEqual([false, true]);
    const third = await submit(C, "xt-draft-1");
    expect(third).toMatchObject({ alreadySaved: true, order: { order_id: first.order.order_id, total: first.order.total } });
    expect(await count(owner.shared, C, "xt-draft-1")).toBe(1);
  }, 120_000);

  it("the same draft id in another company is that company's own order", async () => {
    const theirs = await submit(B, "xt-draft-1");
    expect(theirs.alreadySaved).toBe(false);
    expect(await count(owner.dedicated, B, "xt-draft-1")).toBe(1);
  }, 120_000);

  it("the database itself refuses a second order for a draft", async () => {
    await expect(
      owner.shared.query("INSERT INTO orders (org_id, order_id, customer_id, order_date, draft_id) VALUES ($1, 'SO-9999', 5000, '2026-12-08', 'xt-draft-1')", [C]),
    ).rejects.toThrow(/orders_one_per_draft/);
  });
});
