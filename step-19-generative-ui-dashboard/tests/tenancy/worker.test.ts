// THE CROSS-TENANT SUITE, through the whole Worker: real sign-in, real tokens,
// real D1 and KV. The two sales databases are recording fakes, so we can see
// exactly which database every query reached. The SQL and row-level security
// are attacked against real Postgres in tests/tenancy/sql/.
//
//   Company A: Ayesha's, shared tier.   Company B: Bilal's, enterprise tier.
import { runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { companyMembers } from "../../src/members";
import { userStateFor } from "../../src/user-state";
import { fake } from "../../test/fake-db";
import { BASE, companyOf, connect, mcp, post, refresh, signUp, startConnection, tool, type Connection, type Person } from "./people";

let ayesha: Person;
let bilal: Person;
let a: Connection;
let b: Connection;

// Tells the fakes who is enterprise, like the `tenants` rows would.
function tiers() {
  fake.tenant = (orgId) => (orgId === bilal.ownOrg ? [{ tier: "enterprise", db_binding: "HYPERDRIVE_ENTERPRISE" }] : []);
}
beforeAll(async () => {
  ayesha = await signUp("ayesha@example.com", "Ayesha");
  bilal = await signUp("bilal@example.com", "Bilal");
  fake.reset();
  tiers();
  a = await connect(ayesha);
  b = await connect(bilal);
});
beforeEach(async () => {
  vi.restoreAllMocks();
  fake.reset();
  tiers();
  // These tests are about companies and roles, and call write tools far more
  // often than a person would in a minute. Start each one with an unused rate
  // limit (the limit itself is tested in test/drafts.test.ts).
  for (const p of [ayesha, bilal]) {
    await runInDurableObject(userStateFor(exports.UserState, { orgId: p.ownOrg, userId: p.userId }), (_object, ctx) => void ctx.storage.kv.delete("writes"));
  }
});

const dbsUsed = () => [...new Set(fake.toolQueries().map((c) => c.db))];
const companiesSet = () => [...new Set(fake.calls.filter((c) => c.text.includes("set_config(")).map((c) => c.params[0]))];
const inviteId = (link: string) => new URL(link).searchParams.get("id")!;
const roleOf = async (userId: string, orgId: string) =>
  (await env.AUTH_DB.prepare("SELECT role FROM member WHERE userId = ? AND organizationId = ?").bind(userId, orgId).first<{ role: string }>())?.role;
const invitationsFor = async (email: string) =>
  (await env.AUTH_DB.prepare("SELECT id, status, organizationId FROM invitation WHERE email = ?").bind(email).all<{ id: string; status: string; organizationId: string }>()).results;

// Invites `email` into the caller's company and accepts it as a new person.
async function join(adminToken: string, email: string, name: string, role: "member" | "admin" = "member") {
  const invited = await tool(adminToken, "invite_member", { email, role });
  expect(invited.isError, invited.content[0]?.text).toBeFalsy();
  const person = await signUp(email, name);
  const accepted = await post("/api/auth/organization/accept-invitation", { invitationId: inviteId(invited.structuredContent.link) }, person.cookie);
  expect(accepted.status, accepted.text).toBe(200);
  return person;
}

describe("each company reaches only its own database", () => {
  it("A's queries go to the shared database and B's to the dedicated one, with their own company set", async () => {
    await tool(a.token, "list_orders");
    expect(dbsUsed()).toEqual(["shared"]);
    expect(companiesSet()).toEqual([ayesha.ownOrg]);
    fake.reset();
    tiers();
    await tool(b.token, "list_orders");
    expect(dbsUsed()).toEqual(["HYPERDRIVE_ENTERPRISE"]);
    expect(companiesSet()).toEqual([bilal.ownOrg]);
  });

  it("the log line names the company, the request and the database tier", async () => {
    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...args) => void lines.push(args.join(" ")));
    await tool(b.token, "list_orders");
    expect(JSON.parse(lines.at(-1)!)).toMatchObject({ tenant: `org:${bilal.ownOrg}`, db: "enterprise", tool: "list_orders", requestId: expect.any(String) });
  });

  it("a broken tenant record gets 503 and no query at all, never the shared database", async () => {
    fake.tenant = () => [{ tier: "enterprise", db_binding: "HYPERDRIVE_NOT_THERE" }];
    const res = await mcp(a.token, "tools/call", { name: "list_orders", arguments: {} }, "list_orders");
    expect(res.status).toBe(503);
    expect(JSON.stringify(res.body)).not.toContain("HYPERDRIVE");
    expect(fake.toolQueries()).toEqual([]);
  });
});

describe("no way to name another company", () => {
  it("no tool takes a company, user or tenant id", async () => {
    const res = await mcp(a.token, "tools/list");
    for (const t of res.body.result.tools) {
      for (const field of Object.keys(t.inputSchema.properties ?? {})) expect(field, t.name).not.toMatch(/org|company|user|tenant|sql|query/i);
    }
  });

  it("smuggled org_id and user_id arguments change nothing", async () => {
    const args = { org_id: bilal.ownOrg, orgId: bilal.ownOrg, user_id: bilal.userId };
    for (const [name, extra] of [["list_orders", {}], ["get_sales_summary", { group_by: "month" }], ["find_customers_and_products", { text: "rice" }], ["get_company_settings", {}]] as const) {
      await tool(a.token, name, { ...extra, ...args });
    }
    await tool(a.token, "update_company_settings", { currency: "EUR", ...args });
    expect(companiesSet()).toEqual([ayesha.ownOrg]);
    expect(JSON.stringify(fake.calls)).not.toContain(bilal.ownOrg);
    const members = await tool(a.token, "list_company_members", args);
    expect(members.structuredContent.members.map((m: { email: string }) => m.email)).toEqual([ayesha.email]);
  });

  it("the order resource has no company in its address; B's order number reads as 'not found' for A", async () => {
    const templates = await mcp(a.token, "resources/templates/list");
    expect(templates.body.result.resourceTemplates.map((t: { uriTemplate: string }) => t.uriTemplate)).toEqual(["stockroom://orders/{orderNumber}", "skill://{+path}"]); // the second is step 10's skill files, also with no company in it
    const read = (token: string, uri: string) => mcp(token, "resources/read", { uri }, uri);
    // Only B's database has SO-9001.
    fake.respond = (text, params, db) =>
      text.includes("ORDER BY i.line_no") && db === "HYPERDRIVE_ENTERPRISE" && params[1] === "SO-9001"
        ? [{ order_id: "SO-9001", order_date: "2026-06-15", customer_id: 1, customer: "Rival Secret Traders", line_no: 1, product_id: 1, product: "P", quantity: 1, unit_price: 9 }]
        : [];
    const own = await read(b.token, "stockroom://orders/SO-9001");
    expect(own.body.result.contents[0].text).toContain("Rival Secret Traders");
    expect(own.body.result.cacheScope).toBe("private");
    const theirs = await read(a.token, "stockroom://orders/SO-9001");
    const missing = await read(a.token, "stockroom://orders/SO-9999");
    expect(theirs.body.error.message).toBe(missing.body.error.message);
    expect(JSON.stringify(theirs.body)).not.toContain("Rival");
    // The get_order tool answers the same way.
    const toolOwn = await tool(b.token, "get_order", { order_number: "SO-9001" });
    expect(toolOwn.structuredContent).toMatchObject({ order_id: "SO-9001", customer: "Rival Secret Traders", total: 9, currency: "PKR" });
    fake.reset();
    tiers();
    fake.respond = () => [];
    const toolTheirs = await tool(a.token, "get_order", { order_number: "SO-9001", org_id: bilal.ownOrg });
    const toolMissing = await tool(a.token, "get_order", { order_number: "SO-9999" });
    expect(toolTheirs.isError).toBe(true);
    expect(toolTheirs.content).toEqual(toolMissing.content);
    expect(toolTheirs.content[0]!.text).toBe("No order with that number in your company.");
    expect(companiesSet().every((org) => org === ayesha.ownOrg)).toBe(true);
    expect(dbsUsed()).toEqual(["shared"]);
    // Addresses that try to carry a company are not orders at all.
    for (const uri of [`stockroom://orders/${bilal.ownOrg}:SO-9001`, `stockroom://${bilal.ownOrg}/orders/SO-9001`]) {
      expect((await read(a.token, uri)).body.error, uri).toBeTruthy();
    }
  });

  it("the server offers no prompts", async () => {
    const res = await mcp(a.token, "prompts/list");
    expect(res.body.result?.prompts ?? []).toEqual([]);
  });
});

describe("settings and their cache", () => {
  it("are cached under the company's own key; one company never sees another's", async () => {
    fake.settings = (orgId) => [
      { currency: orgId === bilal.ownOrg ? "USD" : "PKR", fiscal_year_start_month: 7, sales_threshold: 0, daily_order_limit: 100 },
    ];
    await env.SETTINGS_KV.delete(`org:${ayesha.ownOrg}:settings`);
    await env.SETTINGS_KV.delete(`org:${bilal.ownOrg}:settings`);
    expect((await tool(b.token, "get_company_settings")).structuredContent.currency).toBe("USD");
    expect((await tool(a.token, "get_company_settings")).structuredContent.currency).toBe("PKR");
    expect(await env.SETTINGS_KV.get(`org:${bilal.ownOrg}:settings`)).toContain("USD");
    expect(await env.SETTINGS_KV.get(`org:${ayesha.ownOrg}:settings`)).toContain("PKR");
  });

  it("the cache is cleared when an admin saves", async () => {
    await env.SETTINGS_KV.put(`org:${ayesha.ownOrg}:settings`, JSON.stringify({ currency: "OLD" }));
    fake.respond = (text) =>
      text.includes("INSERT INTO company_settings") ? [{ currency: "AED", fiscal_year_start_month: 1, sales_threshold: 0, daily_order_limit: 100 }] : [];
    const saved = await tool(a.token, "update_company_settings", { currency: "AED" });
    expect(saved.structuredContent.currency).toBe("AED");
    expect(await env.SETTINGS_KV.get(`org:${ayesha.ownOrg}:settings`)).toBeNull();
  });

  it("refuses an empty or invalid change", async () => {
    for (const args of [{}, { currency: "rupees" }, { fiscal_year_start_month: 13 }, { daily_order_limit: 0 }, { sales_threshold: -1 }]) {
      expect((await tool(a.token, "update_company_settings", args)).isError, JSON.stringify(args)).toBe(true);
    }
    expect(fake.toolQueries()).toEqual([]);
  });
});

describe("choosing a company when connecting", () => {
  let sana: Person;

  it("a person with one company is not asked", async () => {
    sana = await signUp("solo@example.com", "Solo");
    expect((await connect(sana)).askedForCompany).toBe(false);
  });

  it("with two companies they are asked every time, and the token speaks for the one picked", async () => {
    sana = await join(a.token, "sana@example.com", "Sana");
    const first = await connect(sana, ayesha.ownOrg);
    expect(first.askedForCompany).toBe(true);
    expect(companyOf(first.token)).toBe(ayesha.ownOrg);
    const second = await connect(sana, sana.ownOrg);
    expect(second.askedForCompany).toBe(true);
    expect(companyOf(second.token)).toBe(sana.ownOrg);
    // The first token still speaks for the first company, also after a refresh.
    const renewed = await refresh(first);
    expect(renewed.status).toBe(200);
    expect(companyOf(renewed.json.access_token!)).toBe(ayesha.ownOrg);
    const list = await tool(first.token, "list_my_companies");
    expect(list.structuredContent.companies.filter((c: { current: boolean }) => c.current)).toHaveLength(1);
    expect(JSON.stringify(list.structuredContent)).not.toContain(ayesha.ownOrg);
  });

  it("cannot choose a company they don't belong to", async () => {
    const start = await startConnection(sana);
    expect(start.location).toContain("/select-company");
    const set = await post("/api/auth/organization/set-active", { organizationId: bilal.ownOrg }, sana.cookie);
    expect(set.status).toBeGreaterThanOrEqual(400);
  });

  it("even a session forced to a foreign company gets no token for it", async () => {
    const eve = await signUp("eve@example.com", "Eve");
    await env.AUTH_DB.prepare("UPDATE session SET activeOrganizationId = ? WHERE userId = ?").bind(bilal.ownOrg, eve.userId).run();
    const c = await connect(eve);
    expect(companyOf(c.token)).toBe(eve.ownOrg);
  });

  it("serves the picker page", async () => {
    const res = await exports.default.fetch(`${BASE}/select-company`);
    expect(await res.text()).toContain("Which company");
  });
});

describe("invitations", () => {
  it("only an admin invites; the same call returns the same link", async () => {
    const one = await tool(a.token, "invite_member", { email: "New.Person@Example.com" });
    const two = await tool(a.token, "invite_member", { email: "new.person@example.com" });
    expect(one.structuredContent.link).toBe(two.structuredContent.link);
    expect(one.structuredContent.link.startsWith(`${BASE}/invite?id=`)).toBe(true);
    expect(await invitationsFor("new.person@example.com")).toEqual([expect.objectContaining({ status: "pending", organizationId: ayesha.ownOrg })]);
    const asAdmin = await tool(a.token, "invite_member", { email: "new.person@example.com", role: "admin" });
    expect(asAdmin.structuredContent.link).not.toBe(one.structuredContent.link);
    expect((await invitationsFor("new.person@example.com")).map((i) => i.status).sort()).toEqual(["canceled", "pending"]);
  });

  it("another email cannot use the link, it works only once, and it expires", async () => {
    const invited = await tool(a.token, "invite_member", { email: "carol@example.com" });
    const id = inviteId(invited.structuredContent.link);
    const thief = await signUp("thief@example.com", "Thief");
    const stolen = await post("/api/auth/organization/accept-invitation", { invitationId: id }, thief.cookie);
    expect(stolen.status).toBeGreaterThanOrEqual(400);
    expect(await roleOf(thief.userId, ayesha.ownOrg)).toBeUndefined();
    const carol = await signUp("carol@example.com", "Carol");
    expect((await post("/api/auth/organization/accept-invitation", { invitationId: id }, carol.cookie)).status).toBe(200);
    expect((await post("/api/auth/organization/accept-invitation", { invitationId: id }, carol.cookie)).status).toBeGreaterThanOrEqual(400);

    const late = await tool(a.token, "invite_member", { email: "late@example.com" });
    await env.AUTH_DB.prepare("UPDATE invitation SET expiresAt = ? WHERE id = ?").bind(new Date(Date.now() - 1000).toISOString(), inviteId(late.structuredContent.link)).run();
    const person = await signUp("late@example.com", "Late");
    expect((await post("/api/auth/organization/accept-invitation", { invitationId: inviteId(late.structuredContent.link) }, person.cookie)).status).toBeGreaterThanOrEqual(400);
    expect(await roleOf(person.userId, ayesha.ownOrg)).toBeUndefined();
  });

  it("a plain member cannot read the open invitation links, and an outsider cannot list them", async () => {
    const secret = inviteId((await tool(a.token, "invite_member", { email: "hidden@example.com" })).structuredContent.link);
    const member = await join(a.token, "reader@example.com", "Reader");
    const outsider = await signUp("outsider@example.com", "Outsider");
    for (const who of [member, outsider]) {
      for (const path of [`/api/auth/organization/list-invitations?organizationId=${ayesha.ownOrg}`, `/api/auth/organization/get-full-organization?organizationId=${ayesha.ownOrg}`]) {
        const res = await exports.default.fetch(BASE + path, { headers: { cookie: who.cookie } });
        expect(await res.text(), `${who.email} ${path}`).not.toContain(secret);
      }
    }
  });

  it("the invitation page is served", async () => {
    const res = await exports.default.fetch(`${BASE}/invite?id=x`);
    expect(await res.text()).toContain("accept-invitation");
  });
});

describe("roles and removal take effect on the next call", () => {
  // The role in the tenant context was read when the request arrived. If the
  // person is demoted after that, the action itself must still refuse.
  it("re-checks admin rights right before acting, so a stale 'admin' context changes nothing", async () => {
    const boss = await signUp("stale-boss@example.com", "Stale Boss");
    const other = await signUp("stale-other@example.com", "Stale Other");
    await env.AUTH_DB.prepare("INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES ('m-stale', ?, ?, 'member', ?)")
      .bind(boss.ownOrg, other.userId, new Date().toISOString())
      .run();
    // `other` is only a member in D1, but this context still says admin.
    const members = companyMembers(env, { orgId: boss.ownOrg, userId: other.userId, role: "admin", tier: "shared", requestId: "stale" });
    await expect(members.invite("new@example.com", "admin")).rejects.toThrow(/403 Forbidden/);
    await expect(members.remove(boss.email, false)).rejects.toThrow(/403 Forbidden/);
    await expect(members.remove(boss.email, true)).rejects.toThrow(/403 Forbidden/);
    const left = await env.AUTH_DB.prepare("SELECT count(*) AS n FROM member WHERE organizationId = ?").bind(boss.ownOrg).first<{ n: number }>();
    expect(left?.n).toBe(2);
    const invited = await env.AUTH_DB.prepare("SELECT count(*) AS n FROM invitation WHERE organizationId = ?").bind(boss.ownOrg).first<{ n: number }>();
    expect(invited?.n).toBe(0);
  });

  const ADMIN_ONLY = [
    ["update_company_settings", { currency: "USD" }],
    ["invite_member", { email: "x@example.com" }],
    ["remove_member", { email: "x@example.com" }],
    ["list_company_members", {}],
  ] as const;

  it("a member gets a 403-style error from every admin tool, and nothing is written", async () => {
    const m = await join(a.token, "member@example.com", "Member");
    const c = await connect(m, ayesha.ownOrg);
    fake.reset();
    tiers();
    for (const [name, args] of ADMIN_ONLY) {
      const res = await tool(c.token, name, args);
      expect(res.isError, name).toBe(true);
      expect(res.content[0]?.text, name).toContain("403");
    }
    expect(fake.toolQueries()).toEqual([]);
    expect(await invitationsFor("x@example.com")).toEqual([]);
  });

  it("a demoted admin is refused on the next call with the same token", async () => {
    const p = await join(a.token, "second.admin@example.com", "Second", "admin");
    const c = await connect(p, ayesha.ownOrg);
    expect((await tool(c.token, "list_company_members")).isError).toBeFalsy();
    await env.AUTH_DB.prepare("UPDATE member SET role = 'member' WHERE userId = ? AND organizationId = ?").bind(p.userId, ayesha.ownOrg).run();
    expect((await tool(c.token, "update_company_settings", { currency: "USD" })).content[0]?.text).toContain("403");
  });

  it("remove_member asks first, then removes: next call 401, refresh refused, open links dead", async () => {
    const p = await join(a.token, "leaver@example.com", "Leaver");
    const c = await connect(p, ayesha.ownOrg);
    // The first call only asks (the person has not said yes yet): nothing changes.
    const asked = (await mcp(a.token, "tools/call", { name: "remove_member", arguments: { email: p.email } }, "remove_member")).body.result;
    expect(asked.structuredContent).toMatchObject({ status: "needs_confirmation", type_this: "REMOVE" });
    expect(asked.content[0].text).toContain(p.email);
    expect((await mcp(c.token, "tools/list")).status).toBe(200);
    const done = await tool(a.token, "remove_member", { email: p.email });
    expect(done.structuredContent).toMatchObject({ removed: true });
    expect((await mcp(c.token, "tools/list")).status).toBe(401);
    expect((await mcp(c.token, "resources/read", { uri: "stockroom://orders/SO-0001" }, "stockroom://orders/SO-0001")).status).toBe(401);
    expect((await refresh(c)).status).toBeGreaterThanOrEqual(400);
    // Inviting them again does not bring the old connection back to life.
    const again = await tool(a.token, "invite_member", { email: p.email });
    await post("/api/auth/organization/accept-invitation", { invitationId: inviteId(again.structuredContent.link) }, p.cookie);
    expect((await refresh(c)).status).toBeGreaterThanOrEqual(400);
  });

  it("cancels an open invitation of someone who has not joined", async () => {
    await tool(a.token, "invite_member", { email: "pending@example.com" });
    const done = await tool(a.token, "remove_member", { email: "pending@example.com" });
    expect(done.structuredContent).toMatchObject({ removed: true, wasMember: false, pendingInvitations: 1 });
    expect((await invitationsFor("pending@example.com")).map((i) => i.status)).toEqual(["canceled"]);
  });

  it("answers the same for an unknown email and for someone in another company, and touches neither", async () => {
    const other = await tool(a.token, "remove_member", { email: bilal.email });
    const unknown = await tool(a.token, "remove_member", { email: "nobody@example.com" });
    expect(other.content[0]!.text.replace(bilal.email, "#")).toBe(unknown.content[0]!.text.replace("nobody@example.com", "#"));
    expect(await roleOf(bilal.userId, bilal.ownOrg)).toBe("admin");
  });

  it("nobody removes themselves, and two admins removing each other leave one admin", async () => {
    expect((await tool(a.token, "remove_member", { email: ayesha.email })).content[0]?.text).toContain("cannot remove yourself");
    const boss = await signUp("boss@example.com", "Boss");
    const bossToken = (await connect(boss)).token;
    const peer = await join(bossToken, "peer@example.com", "Peer", "admin");
    const peerToken = (await connect(peer, boss.ownOrg)).token;
    await Promise.all([
      tool(bossToken, "remove_member", { email: peer.email }).catch(() => undefined),
      tool(peerToken, "remove_member", { email: boss.email }).catch(() => undefined),
    ]);
    const admins = await env.AUTH_DB.prepare("SELECT count(*) AS n FROM member WHERE organizationId = ? AND role = 'admin'").bind(boss.ownOrg).first<{ n: number }>();
    expect(admins!.n).toBe(1);
  });
});

// Last, because it adds a person to Ayesha's company.
describe("the draft order (step 11) belongs to one person in one company", () => {
  it("the SAME user in two companies has two drafts, each on its own object", async () => {
    const p = await join(a.token, "two.companies@example.com", "Two");
    const inAyeshas = await connect(p, ayesha.ownOrg);
    const inOwn = await connect(p, p.ownOrg);
    fake.respond = (text) => (text.includes("FROM customers WHERE") ? [{ id: 4, name: "City Mart" }] : []);
    expect((await tool(inAyeshas.token, "add_to_draft", { customer_id: 4 })).isError).toBeFalsy();
    expect((await tool(inAyeshas.token, "view_draft")).structuredContent.customer_id).toBe(4);
    expect((await tool(inOwn.token, "view_draft")).structuredContent.customer_id).toBeUndefined();
    // ...and the company's admin sees their own draft, not the member's.
    expect((await tool(a.token, "view_draft")).structuredContent.customer_id).toBeUndefined();
  });

  it("smuggled user or company arguments do not reach another draft", async () => {
    fake.respond = (text) => (text.includes("FROM customers WHERE") ? [{ id: 4, name: "City Mart" }] : []);
    await tool(a.token, "add_to_draft", { customer_id: 4 });
    const res = await tool(b.token, "view_draft", { user_id: ayesha.userId, org_id: ayesha.ownOrg });
    expect(res.structuredContent?.customer_id).toBeUndefined();
  });
});
