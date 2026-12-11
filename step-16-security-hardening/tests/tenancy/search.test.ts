// STEP 08 through the whole Worker: search by meaning and policy documents.
// Real sign-in, real tokens, real D1 and KV; the two sales databases are
// recording fakes, so we can see which database each query reached and in
// which order. The SQL (vectors, <=>, row-level security) is tested against
// real Postgres in test/sql/vector.test.ts and tests/tenancy/sql/.
//
//   Company A: Ayesha's, shared tier, she is its admin.  A member joins A.
//   Company B: Bilal's, enterprise tier.
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { fake } from "../../test/fake-db";
import { connect, mcp, post, signUp, tool, type Connection, type Person } from "./people";

let ayesha: Person;
let bilal: Person;
let a: Connection;
let b: Connection;
let member: Connection;

const inviteId = (link: string) => new URL(link).searchParams.get("id")!;
const tiers = () => {
  fake.tenant = (orgId) => (orgId === bilal.ownOrg ? [{ tier: "enterprise", db_binding: "HYPERDRIVE_ENTERPRISE" }] : []);
};

beforeAll(async () => {
  ayesha = await signUp("ayesha-s@example.com", "Ayesha");
  bilal = await signUp("bilal-s@example.com", "Bilal");
  fake.reset();
  tiers();
  a = await connect(ayesha);
  b = await connect(bilal);
  const invited = await tool(a.token, "invite_member", { email: "sana-s@example.com", role: "member" });
  const sana = await signUp("sana-s@example.com", "Sana");
  const accepted = await post("/api/auth/organization/accept-invitation", { invitationId: inviteId(invited.structuredContent.link) }, sana.cookie);
  expect(accepted.status, accepted.text).toBe(200);
  member = await connect(sana, ayesha.ownOrg);
});
beforeEach(() => {
  fake.reset();
  tiers();
});

const companiesSet = () => [...new Set(fake.calls.filter((c) => c.text.includes("set_config(")).map((c) => c.params[0]))];
const dbsUsed = () => [...new Set(fake.toolQueries().map((c) => c.db))];
const rows = (...r: Record<string, unknown>[]) => (text: string) => (text.includes("FROM policy_passages p") ? r : []);

describe("the tools list", () => {
  it("has the three search tools; none takes a company or user id; annotations are right", async () => {
    const res = await mcp(a.token, "tools/list");
    const tools = res.body.result.tools as { name: string; description?: string; annotations: Record<string, boolean>; inputSchema: { properties: Record<string, unknown> } }[];
    const by = Object.fromEntries(tools.map((t) => [t.name, t]));
    expect(Object.keys(by[`search_sales_policy`]!.inputSchema.properties)).toEqual(["question"]);
    expect(Object.keys(by[`find_products`]!.inputSchema.properties)).toEqual(["description"]);
    expect(Object.keys(by[`add_policy_document`]!.inputSchema.properties)).toEqual(["documentId", "title", "text", "confirmation_token", "confirm_text"]);
    expect(by.search_sales_policy!.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
    expect(by.find_products!.annotations).toMatchObject({ readOnlyHint: true, idempotentHint: true, openWorldHint: false });
    expect(by.add_policy_document!.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false });
    // The descriptions tell the model how to behave.
    expect(by.search_sales_policy!.description ?? "").toMatch(/cite every passage/i);
    expect(by.search_sales_policy!.description ?? "").toMatch(/never answer from your own general knowledge/i);
  });
});

describe("search_sales_policy", () => {
  it("returns the nearest passages with citations, as one company, in one transaction", async () => {
    fake.respond = rows(
      { document_id: "discounts", title: "Discounts", line: 1, text: "No salesperson may give more than 10 percent.", similarity: "0.8123" },
      { document_id: "returns", title: "Returns", line: 2, text: "Far away.", similarity: "0.05" },
    );
    const res = await tool(a.token, "search_sales_policy", { question: "what is the maximum discount?" });
    expect(res.isError).toBeFalsy();
    expect(res.structuredContent.abstained).toBe(false);
    expect(res.structuredContent.passages).toEqual([
      { document_id: "discounts", title: "Discounts", line: 1, text: "No salesperson may give more than 10 percent.", similarity: 0.812, citation: "Discounts, line 1" },
    ]);
    expect(res.content[0]!.text).toContain("[Discounts, line 1]");
    expect(res.content[0]!.text).toContain("Cite each passage you use");
    expect(companiesSet()).toEqual([ayesha.ownOrg]);
    expect(dbsUsed()).toEqual(["shared"]);
    // The SQL carries the vector and the model, never the question text or a company.
    const search = fake.toolQueries().find((c) => c.text.includes("<=>"))!;
    expect(String(search.params[0])).toMatch(/^\[.*\]$/);
    expect(search.params[1]).toBe("test-lexicon");
    expect(JSON.stringify(search.params)).not.toContain("maximum discount");
    // one transaction: BEGIN ... COMMIT on one connection
    const tx = fake.lastTransaction().map((c) => c.text.split(/\s+/)[0]);
    expect(tx[0]).toBe("BEGIN");
    expect(tx.at(-1)).toBe("COMMIT");
  });

  it("abstains with the fixed message when nothing is close enough", async () => {
    const res = await tool(a.token, "search_sales_policy", { question: "can I park my camel here?" });
    expect(res.isError).toBeFalsy();
    expect(res.structuredContent).toEqual({ abstained: true, message: expect.stringContaining("No policy passage is close enough"), passages: [] });
    expect(res.content[0]!.text).toBe("No policy passage is close enough. Say the policies don't cover it and suggest asking a manager.");
  });

  it("says which model made the stored vectors when it differs from the one in use", async () => {
    fake.respond = (text) => (text.includes("embedding_model <> $1") ? [{ embedding_model: "@cf/baai/bge-m3" }] : []);
    const res = await tool(a.token, "search_sales_policy", { question: "what is the maximum discount?" });
    expect(res.structuredContent.abstained).toBe(true);
    expect(res.content[0]!.text).toContain("embedded with @cf/baai/bge-m3, not test-lexicon");
    expect(res.content[0]!.text).toContain("npm run embed");
  });

  it("an enterprise company searches its own database, with its own company set", async () => {
    await tool(b.token, "search_sales_policy", { question: "what is the maximum discount?" });
    expect(dbsUsed()).toEqual(["HYPERDRIVE_ENTERPRISE"]);
    expect(companiesSet()).toEqual([bilal.ownOrg]);
  });

  it("refuses a question that is too short or too long before any database call", async () => {
    const short = await mcp(a.token, "tools/call", { name: "search_sales_policy", arguments: { question: "hi" } }, "search_sales_policy");
    const long = await mcp(a.token, "tools/call", { name: "search_sales_policy", arguments: { question: "x".repeat(501) } }, "search_sales_policy");
    for (const r of [short, long]) expect(JSON.stringify(r.body)).toMatch(/error|invalid|too/i);
    expect(fake.toolQueries()).toEqual([]);
  });
});

describe("find_products", () => {
  it("returns products with sku and similarity above the threshold", async () => {
    fake.respond = (text) =>
      text.includes("description_embedding <=>")
        ? [
            { product_id: 1, name: "Sella Rice 5kg", sku: "RICE-SEL-5KG", category: "Rice & Flour", list_price: "1650.00", similarity: "0.71" },
            { product_id: 9, name: "Black Tea 950g", sku: null, category: "Tea", list_price: "1450.00", similarity: "0.02" },
          ]
        : [];
    const res = await tool(a.token, "find_products", { description: "parboiled rice that stays firm" });
    expect(res.structuredContent.products).toEqual([{ product_id: 1, name: "Sella Rice 5kg", sku: "RICE-SEL-5KG", category: "Rice & Flour", price: 1650, similarity: 0.71, matched_by: "meaning" }]);
    expect(companiesSet()).toEqual([ayesha.ownOrg]);
  });
  it("finds a product by its exact code, even when the meaning search finds nothing close", async () => {
    fake.respond = (text) => (text.includes("upper(p.sku)") ? [{ product_id: 7, name: "Canola Oil 1L", sku: "OIL-CANO-1L", category: "Oil & Ghee", list_price: "520.00" }] : []);
    const res = await tool(a.token, "find_products", { description: "What is the price of OIL-CANO-1L?" });
    expect(res.structuredContent.abstained).toBe(false);
    expect(res.structuredContent.products).toEqual([{ product_id: 7, name: "Canola Oil 1L", sku: "OIL-CANO-1L", category: "Oil & Ghee", price: 520, similarity: 1, matched_by: "code" }]);
    const byCode = fake.toolQueries().find((c) => c.text.includes("upper(p.sku)"))!;
    expect(byCode.params[0]).toEqual(["OIL-CANO-1L"]);
  });
  it("does not run a code lookup for an ordinary sentence", async () => {
    await tool(a.token, "find_products", { description: "long grain rice for biryani" });
    expect(fake.toolQueries().some((c) => c.text.includes("upper(p.sku)"))).toBe(false);
  });
  it("says so when the company has no embedded products yet", async () => {
    const res = await tool(a.token, "find_products", { description: "parboiled rice that stays firm" });
    expect(res.structuredContent.abstained).toBe(true);
    expect(res.content[0]!.text).toContain("npm run embed -- --products");
  });
});

describe("add_policy_document", () => {
  const rules = "# Discounts\n1. No discount above 10 percent.\n2. Orders over 100,000 PKR get 3 percent.";

  it("an admin replaces a document in ONE transaction: version up, old passages deleted, new ones inserted", async () => {
    fake.respond = (text) => (text.includes("INSERT INTO policy_documents") ? [{ version: 2 }] : []);
    const res = await tool(a.token, "add_policy_document", { documentId: "discounts", title: "Discounts", text: rules });
    expect(res.isError, res.content[0]?.text).toBeFalsy();
    expect(res.structuredContent).toEqual({ document_id: "discounts", title: "Discounts", version: 2, rules: 2 });
    expect(res.content[0]!.text).toContain("version 2");
    expect(res.content[0]!.text).toContain("previous version was replaced");
    const tx = fake.lastTransaction().map((c) => c.text.split(/\s+/)[0]);
    expect(tx).toEqual(["BEGIN", "SELECT", "INSERT", "DELETE", "INSERT", "INSERT", "COMMIT"]);
    // the company written is the token's, and is the same on every statement
    const writes = fake.toolQueries().filter((c) => /^(INSERT|DELETE)/.test(c.text));
    for (const w of writes) expect(w.params[0]).toBe(ayesha.ownOrg);
    expect(companiesSet()).toEqual([ayesha.ownOrg]);
  });

  it("a failure halfway rolls everything back (the old document stays)", async () => {
    fake.respond = (text) => {
      if (text.includes("INSERT INTO policy_documents")) return [{ version: 2 }];
      if (text.includes("INSERT INTO policy_passages")) throw new Error("boom");
      return [];
    };
    const res = await tool(a.token, "add_policy_document", { documentId: "discounts", text: rules });
    expect(res.isError).toBe(true);
    const tx = fake.lastTransaction().map((c) => c.text.split(/\s+/)[0]);
    expect(tx.at(-1)).toBe("ROLLBACK");
    expect(tx).not.toContain("COMMIT");
  });

  it("a member is refused with 403, and no query is made", async () => {
    const res = await tool(member.token, "add_policy_document", { documentId: "discounts", text: rules });
    expect(res.isError).toBe(true);
    expect(res.content[0]!.text).toMatch(/403 Forbidden: only company admins/);
    expect(fake.toolQueries()).toEqual([]);
  });

  it("text without numbered rules is refused with how to fix it", async () => {
    const res = await tool(a.token, "add_policy_document", { documentId: "discounts", text: "Just a paragraph about discounts." });
    expect(res.isError).toBe(true);
    expect(res.content[0]!.text).toMatch(/No numbered rules found.*starting with its number/);
    expect(fake.toolQueries()).toEqual([]);
  });

  it("text that is too large is refused with what to do", async () => {
    const res = await tool(a.token, "add_policy_document", { documentId: "discounts", text: "1. " + "x".repeat(9000) });
    expect(res.isError).toBe(true);
    expect(res.content[0]!.text).toMatch(/limit is 8000.*Split/);
    expect(fake.toolQueries()).toEqual([]);
  });

  it("a bad document id is refused before anything happens", async () => {
    const res = await mcp(a.token, "tools/call", { name: "add_policy_document", arguments: { documentId: "Bad Id!", text: rules } }, "add_policy_document");
    expect(JSON.stringify(res.body)).toMatch(/lower-case id|invalid/i);
    expect(fake.toolQueries()).toEqual([]);
  });

  it("an enterprise admin writes to the enterprise database only", async () => {
    fake.respond = (text) => (text.includes("INSERT INTO policy_documents") ? [{ version: 1 }] : []);
    await tool(b.token, "add_policy_document", { documentId: "discounts", text: rules });
    expect(dbsUsed()).toEqual(["HYPERDRIVE_ENTERPRISE"]);
    for (const w of fake.toolQueries().filter((c) => /^(INSERT|DELETE)/.test(c.text))) expect(w.params[0]).toBe(bilal.ownOrg);
  });
});

