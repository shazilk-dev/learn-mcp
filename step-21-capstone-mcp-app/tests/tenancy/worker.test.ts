// THE CROSS-TENANT SUITE, through the whole Worker: real sign-in, real tokens,
// real D1. The inventory database is a recording fake, so we can see exactly
// which company every query ran as. The SQL and row-level security are attacked
// against real Postgres in test/sql/ (tools.test.ts runs every inventory rule as
// both companies). Here: one company's order numbers and skus are "not found"
// for the other, and every query runs as the caller's company. Phase 5 adds the
// Workflow, resources and prompts.
//
//   Company A: Ayesha's.   Company B: Bilal's. Both in the shared tables.
import { env, exports } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { companyMembers } from "../../src/members";
import { fake } from "../../test/fake-db";
import { useFakeShop } from "../../test/fake-shop";
import { BASE, companyOf, connect, mcp, post, refresh, signUp, startConnection, tool, type Connection, type Person } from "./people";

let ayesha: Person;
let bilal: Person;
let a: Connection;
let b: Connection;

beforeAll(async () => {
  ayesha = await signUp("ayesha@example.com", "Ayesha");
  bilal = await signUp("bilal@example.com", "Bilal");
  fake.reset();
  a = await connect(ayesha);
  b = await connect(bilal);
});
beforeEach(() => {
  vi.restoreAllMocks();
  fake.reset();
});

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

describe("each company's queries run as that company", () => {
  it("A's transaction sets A, and B's sets B", async () => {
    await tool(a.token, "get_company_settings");
    expect(companiesSet()).toEqual([ayesha.ownOrg]);
    fake.reset();
    await tool(b.token, "get_company_settings");
    expect(companiesSet()).toEqual([bilal.ownOrg]);
  });

  it("the log line names the company, the request and the database tier", async () => {
    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...args) => void lines.push(args.join(" ")));
    await tool(b.token, "get_company_settings");
    expect(JSON.parse(lines.at(-1)!)).toMatchObject({ tenant: `org:${bilal.ownOrg}`, db: "shared", tool: "get_company_settings", requestId: expect.any(String) });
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
    await tool(a.token, "get_company_settings", args);
    await tool(a.token, "update_company_settings", { low_stock_safety_days: 5, ...args });
    expect(companiesSet()).toEqual([ayesha.ownOrg]);
    expect(JSON.stringify(fake.calls)).not.toContain(bilal.ownOrg);
    const members = await tool(a.token, "list_company_members", args);
    expect(members.structuredContent.members.map((m: { email: string }) => m.email)).toEqual([ayesha.email]);
  });

  it("Bilal's company, using Ayesha's order numbers and skus, gets 'not found' from every inventory tool, and every query ran as Bilal's company", async () => {
    fake.reset(); // the fake answers no rows, which is what row-level security leaves of another company's data
    const reads: [string, Record<string, unknown>, RegExp][] = [
      ["get_purchase_order", { po_number: "PO-0002" }, /No purchase order PO-0002 in your shop/],
      ["submit_order", { po_number: "PO-0002" }, /No purchase order PO-0002 in your shop/],
      ["reject_order", { po_number: "PO-0002", reason: "taking over" }, /No purchase order PO-0002 in your shop/],
      ["cancel_order", { po_number: "PO-0002" }, /No purchase order PO-0002 in your shop/],
      ["approve_order", { po_number: "PO-0002" }, /No purchase order PO-0002 in your shop/],
      ["update_order_line", { po_number: "PO-0002", sku: "OIL-5L", qty: 1 }, /No purchase order PO-0002 in your shop/],
      ["record_delivery", { po_number: "PO-0002", lines: [{ sku: "OIL-5L", received: 1 }] }, /No purchase order PO-0002 in your shop/],
      ["get_product", { sku: "OIL-5L" }, /No product OIL-5L in your shop/],
      ["record_stock_out", { lines: [{ sku: "OIL-5L", qty: 1 }] }, /OIL-5L: no such product/],
      ["record_stock_count", { lines: [{ sku: "OIL-5L", counted: 1 }] }, /OIL-5L: no such product/],
      ["add_to_order", { items: [{ sku: "OIL-5L", qty: 1 }] }, /OIL-5L: no such product/],
      ["get_supplier_terms", { supplier: "Al-Madina Traders" }, /No supplier named "Al-Madina Traders" in your shop/],
      ["import_price_list", { supplier: "Al-Madina Traders", csv: "sku,unit_cost\nOIL-5L,1" }, /No supplier named/],
    ];
    for (const [name, args, says] of reads) {
      const res = await tool(b.token, name, args);
      expect(res.isError, name).toBe(true);
      expect(res.content[0]?.text, name).toMatch(says);
    }
    expect(companiesSet()).toEqual([bilal.ownOrg]);
    expect(fake.toolQueries().every((c) => c.params[0] === bilal.ownOrg)).toBe(true);
    expect(fake.toolQueries().filter((c) => /^\s*(INSERT|UPDATE|DELETE)/.test(c.text))).toEqual([]);
  });

  it("both companies see the same four prompts, and listing them touches no data (Phase 5)", async () => {
    const names = async (token: string) => ((await mcp(token, "prompts/list")).body.result?.prompts ?? []).map((p: { name: string }) => p.name);
    fake.reset();
    expect(await names(a.token)).toEqual(["subah-ka-stock-check", "weekly-reorder", "delivery-check", "closing-time-sales"]);
    expect(await names(b.token)).toEqual(await names(a.token));
    expect(fake.toolQueries()).toEqual([]);
  });
});

describe("settings belong to one company", () => {
  it("each company reads its own settings, inside its own transaction", async () => {
    fake.settings = (orgId) => [
      { approval_limit_rs: orgId === bilal.ownOrg ? 50_000 : 150_000, time_zone: "Asia/Karachi", low_stock_safety_days: 3 },
    ];
    expect((await tool(b.token, "get_company_settings")).structuredContent.approval_limit_rs).toBe(50_000);
    expect((await tool(a.token, "get_company_settings")).structuredContent.approval_limit_rs).toBe(150_000);
  });

  it("an admin's save is written for their own company only", async () => {
    fake.respond = (text) =>
      text.includes("INSERT INTO company_settings") ? [{ approval_limit_rs: 200_000, time_zone: "Asia/Karachi", low_stock_safety_days: 3 }] : [];
    const saved = await tool(a.token, "update_company_settings", { approval_limit_rs: 200_000 });
    expect(saved.structuredContent.approval_limit_rs).toBe(200_000);
    const insert = fake.calls.find((c) => c.text.includes("INSERT INTO company_settings"));
    expect(insert?.params[0]).toBe(ayesha.ownOrg);
    expect(companiesSet()).toEqual([ayesha.ownOrg]);
  });

  it("refuses an empty or invalid change", async () => {
    for (const args of [{}, { time_zone: "Pakistan time" }, { low_stock_safety_days: 31 }, { approval_limit_rs: -1 }, { approval_limit_rs: 1.5 }, { approval_limit_rs: 2_000_000_000 }]) {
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
  it("the owner invites; the same call returns the same link", async () => {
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
  it("re-checks owner rights right before acting, so a stale 'owner' context changes nothing", async () => {
    const boss = await signUp("stale-boss@example.com", "Stale Boss");
    const other = await signUp("stale-other@example.com", "Stale Other");
    await env.AUTH_DB.prepare("INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES ('m-stale', ?, ?, 'member', ?)")
      .bind(boss.ownOrg, other.userId, new Date().toISOString())
      .run();
    // `other` is only staff in D1, but this context still says owner.
    const members = companyMembers(env, { orgId: boss.ownOrg, userId: other.userId, role: "owner", tier: "shared", requestId: "stale" });
    await expect(members.invite("new@example.com", "admin")).rejects.toThrow(/403 Forbidden/);
    await expect(members.remove(boss.email, false)).rejects.toThrow(/403 Forbidden/);
    await expect(members.remove(boss.email, true)).rejects.toThrow(/403 Forbidden/);
    const left = await env.AUTH_DB.prepare("SELECT count(*) AS n FROM member WHERE organizationId = ?").bind(boss.ownOrg).first<{ n: number }>();
    expect(left?.n).toBe(2);
    const invited = await env.AUTH_DB.prepare("SELECT count(*) AS n FROM invitation WHERE organizationId = ?").bind(boss.ownOrg).first<{ n: number }>();
    expect(invited?.n).toBe(0);
  });

  // PLAN.md 2.2: what each shop role may NOT do.
  const OWNER_ONLY = [
    ["update_company_settings", { low_stock_safety_days: 4 }],
    ["invite_member", { email: "x@example.com" }],
    ["remove_member", { email: "x@example.com" }],
  ] as const;
  const MANAGER_UP = [
    ["approve_order", { po_number: "PO-0007" }],
    ["reject_order", { po_number: "PO-0007", reason: "too much" }],
    ["cancel_order", { po_number: "PO-0007" }],
    ["save_product", { sku: "OIL-5L", reorder_point: 1 }],
    ["save_supplier", { name: "Al-Madina Traders", lead_time_days: 1 }],
    ["import_price_list", { supplier: "Al-Madina Traders", csv: "sku,unit_cost\nOIL-5L,1" }],
  ] as const;
  const expectForbidden = async (token: string, calls: readonly (readonly [string, Record<string, unknown>])[]) => {
    for (const [name, args] of calls) {
      const res = await tool(token, name, args);
      expect(res.isError, name).toBe(true);
      expect(res.content[0]?.text, name).toContain("403 Forbidden");
    }
  };

  it("staff get a 403 from every manager and owner tool, and the tool's code never runs", async () => {
    const m = await join(a.token, "member@example.com", "Member");
    const c = await connect(m, ayesha.ownOrg);
    fake.reset();
    useFakeShop();
    await expectForbidden(c.token, [...OWNER_ONLY, ...MANAGER_UP]);
    // Not even a read: the role check comes before the tool.
    expect(fake.toolQueries()).toEqual([]);
    expect(await invitationsFor("x@example.com")).toEqual([]);
    // Staff can still do the day-to-day work.
    const sold = await tool(c.token, "record_stock_out", { lines: [{ sku: "OIL-5L", qty: 1 }] });
    expect(sold.isError, sold.content[0]?.text).toBeFalsy();
  });

  it("a manager approves, rejects and edits the catalog, but gets a 403 from the owner's tools", async () => {
    const p = await join(a.token, "manager@example.com", "Manager", "admin");
    const c = await connect(p, ayesha.ownOrg);
    fake.reset();
    useFakeShop();
    await expectForbidden(c.token, OWNER_ONLY);
    const asked = await tool(c.token, "approve_order", { po_number: "PO-0007" });
    expect(asked.content[0]?.text).not.toContain("403");
    expect((await tool(c.token, "reject_order", { po_number: "PO-0007", reason: "Too much tea" })).isError).toBeFalsy();
  });

  it("a demoted manager is refused on the next call with the same token", async () => {
    const p = await join(a.token, "second.manager@example.com", "Second", "admin");
    const c = await connect(p, ayesha.ownOrg);
    useFakeShop();
    expect((await tool(c.token, "reject_order", { po_number: "PO-0007", reason: "Not now" })).isError).toBeFalsy();
    await env.AUTH_DB.prepare("UPDATE member SET role = 'member' WHERE userId = ? AND organizationId = ?").bind(p.userId, ayesha.ownOrg).run();
    expect((await tool(c.token, "reject_order", { po_number: "PO-0007", reason: "Not now" })).content[0]?.text).toContain("403");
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
    expect(await roleOf(bilal.userId, bilal.ownOrg)).toBe("owner");
  });

  it("nobody removes themselves, a manager removes nobody, and an owner is never removed by a tool", async () => {
    expect((await tool(a.token, "remove_member", { email: ayesha.email })).content[0]?.text).toContain("cannot remove yourself");
    const boss = await signUp("boss@example.com", "Boss");
    const bossToken = (await connect(boss)).token;
    const peer = await join(bossToken, "peer@example.com", "Peer", "admin");
    const peerToken = (await connect(peer, boss.ownOrg)).token;
    expect((await tool(peerToken, "remove_member", { email: boss.email })).content[0]?.text).toContain("403");
    // A second owner (made in the sign-in system, never by a tool) can't be removed either.
    await env.AUTH_DB.prepare("UPDATE member SET role = 'owner' WHERE userId = ? AND organizationId = ?").bind(peer.userId, boss.ownOrg).run();
    expect((await tool(bossToken, "remove_member", { email: peer.email })).content[0]?.text).toContain("owners can't be removed");
    const owners = await env.AUTH_DB.prepare("SELECT count(*) AS n FROM member WHERE organizationId = ? AND role = 'owner'").bind(boss.ownOrg).first<{ n: number }>();
    expect(owners!.n).toBe(2);
  });
});

// Last, because it adds a person to Ayesha's company.
