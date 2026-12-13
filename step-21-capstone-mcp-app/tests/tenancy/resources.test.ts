// PHASE 5 CROSS-TENANT: the resources (supplier terms, catalog) and prompts,
// through the whole Worker with real sign-in. The fake database answers like
// row-level security would: each company sees only its own suppliers. The
// queries themselves are proved on real Postgres (test/sql/clock.test.ts).
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { fake } from "../../test/fake-db";
import { connect, mcp, signUp, type Connection, type Person } from "./people";

let ayesha: Person;
let bilal: Person;
let a: Connection;
let b: Connection;

// Ayesha's company has supplier 3; Bilal's has supplier 9. Each query is
// answered only for the company its transaction was set to.
const SUPPLIERS: Record<string, { id: number; name: string }[]> = {};
function fakeSuppliers() {
  fake.respond = (text, p) => {
    const sql = text.replace(/\s+/g, " ");
    // The company this transaction was set to (the fake records set_config without answering it).
    const company = String([...fake.calls].reverse().find((c) => c.text.includes("set_config("))?.params[0] ?? "");
    if (/^SELECT id, name FROM suppliers/.test(sql)) return p[0] === company ? (SUPPLIERS[company] ?? []) : [];
    if (/^SELECT name, whatsapp, payment_days/.test(sql)) {
      const s = p[0] === company ? SUPPLIERS[company]?.find((x) => x.id === p[1]) : undefined;
      return s ? [{ name: s.name, whatsapp: "+923000000001", payment_days: 15, return_window_days: 7, return_terms: "Claim in 7 days.", lead_time_days: 2, notes: "" }] : [];
    }
    if (/FROM products p LEFT JOIN supplier_products/.test(sql)) {
      return p[0] === company ? [{ sku: "RICE-25", name: `${company} rice`, category: "Rice", unit: "bag", reorder_point: 10, supplier: SUPPLIERS[company]?.[0]?.name }] : [];
    }
    return [];
  };
}

beforeAll(async () => {
  ayesha = await signUp("res.ayesha@example.com", "Ayesha");
  bilal = await signUp("res.bilal@example.com", "Bilal");
  fake.reset();
  a = await connect(ayesha);
  b = await connect(bilal);
  SUPPLIERS[ayesha.ownOrg] = [{ id: 3, name: "Al-Madina Traders" }];
  SUPPLIERS[bilal.ownOrg] = [{ id: 9, name: "Karachi Wholesale" }];
});
beforeEach(() => {
  fake.reset();
  fakeSuppliers();
});

const read = (token: string, uri: string) => mcp(token, "resources/read", { uri }, uri);

describe("resources belong to one company", () => {
  it("each company lists only its own suppliers, sent as private (no shared cache)", async () => {
    const listA = (await mcp(a.token, "resources/list")).body.result;
    const listB = (await mcp(b.token, "resources/list")).body.result;
    const supplierUris = (r: { resources: { uri: string }[] }) => r.resources.map((x) => x.uri).filter((u) => u.startsWith("stockroom://suppliers/"));
    expect(supplierUris(listA)).toEqual(["stockroom://suppliers/3"]);
    expect(supplierUris(listB)).toEqual(["stockroom://suppliers/9"]);
    expect(listA.cacheScope).toBe("private");
    expect(listA.ttlMs).toBe(0);
  });

  it("reading your own supplier works; reading the other company's id reads exactly like a missing one", async () => {
    const own = await read(a.token, "stockroom://suppliers/3");
    expect(own.body.result.cacheScope).toBe("private");
    expect(JSON.parse(own.body.result.contents[0].text)).toMatchObject({ name: "Al-Madina Traders", return_window_days: 7 });

    const theirs = await read(a.token, "stockroom://suppliers/9");
    const missing = await read(a.token, "stockroom://suppliers/999");
    expect(theirs.body.error).toBeDefined();
    expect(theirs.body.error.message).toBe(missing.body.error.message);
    expect(JSON.stringify(theirs.body)).not.toContain("Karachi Wholesale");
  });

  it("a badly written id is refused before any query", async () => {
    const res = await read(a.token, "stockroom://suppliers/3%20OR%201=1");
    expect(res.body.error).toBeDefined();
    expect(fake.toolQueries().filter((q) => /FROM suppliers WHERE org_id = \$1 AND id/.test(q.text))).toEqual([]);
  });

  it("the catalog is each company's own, read as that company, and private", async () => {
    const catA = await read(a.token, "stockroom://catalog");
    const catB = await read(b.token, "stockroom://catalog");
    expect(JSON.parse(catA.body.result.contents[0].text).products[0].name).toBe(`${ayesha.ownOrg} rice`);
    expect(JSON.parse(catB.body.result.contents[0].text).products[0].name).toBe(`${bilal.ownOrg} rice`);
    expect(catA.body.result.cacheScope).toBe("private");
  });
});

describe("prompts", () => {
  it("fill in the person's words but carry no company, user or role", async () => {
    const got = await mcp(a.token, "prompts/get", { name: "weekly-reorder", arguments: { supplier: "Al-Madina Traders" } }, "weekly-reorder");
    const text: string = got.body.result.messages[0].content.text;
    expect(text).toContain('supplier "Al-Madina Traders"');
    expect(text).toContain("Do NOT add anything");
    expect(text).not.toContain(ayesha.ownOrg);
    expect(text).not.toContain(ayesha.userId);
    expect(fake.calls).toEqual([]);
  });

  it("refuse an argument that is too long", async () => {
    const got = await mcp(a.token, "prompts/get", { name: "closing-time-sales", arguments: { sales: "x".repeat(2001) } }, "closing-time-sales");
    expect(got.body.error).toBeDefined();
  });
});
