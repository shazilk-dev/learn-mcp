// Step 20: plans, limits, the upgrade page and Stripe's webhook, through the
// whole Worker (real sign-in, real D1, the REAL usage Durable Object) with the
// recording fake database and a fake Stripe. The webhook's signature check is
// Stripe's own library. The billing SQL and row-level security run against a
// real Postgres in test/sql/billing.test.ts.
import { createExecutionContext, createMessageBatch, getQueueResult, introspectWorkflow } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import Stripe from "stripe";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { planStateFrom } from "../src/billing-store";
import { consumeImports } from "../src/import-consumer";
import type { ImportMessage } from "../src/import-rules";
import { NO_PLAN } from "../src/imports";
import type { PlanSource, PlanState } from "../src/plans";
import { REASONS } from "../src/report-rules";
import { reportWorkflowDeps } from "../src/report-workflow";
import { stripeGateway, type CheckoutRequest, type PaymentGateway } from "../src/stripe-gateway";
import { upgradeLinks } from "../src/upgrade-link";
import { PLAN_LIMITS, fixedPlans, planState } from "./billing-helper";
import { saidYes } from "./confirm-helper";
import { fake, fakeDatabases } from "./fake-db";
import { signUpAndConnect } from "./oauth";
import { table } from "./report-table";
import { fetchWorker } from "./worker";

const VERSION = "2026-07-28";
const BASE = "https://example.com";
const WEBHOOK_SECRET = "whsec_test_only_value";
const REAL_RUNS = { reports: exports.SalesReportWorkflow };
const introspectable = (env as unknown as { REPORTS_INTROSPECT: Workflow }).REPORTS_INTROSPECT;

// ---- people ------------------------------------------------------------------
let people = 0;
async function newAdmin() {
  const email = `billing${++people}@example.com`;
  const { token, cookie } = await signUpAndConnect(email, `Billing ${people}`);
  const row = await env.AUTH_DB.prepare(
    "SELECT m.userId AS userId, m.organizationId AS orgId FROM member m JOIN user u ON u.id = m.userId WHERE u.email = ? ORDER BY m.createdAt LIMIT 1",
  )
    .bind(email)
    .first<{ userId: string; orgId: string }>();
  return { token, cookie, ...row! };
}
type Person = Awaited<ReturnType<typeof newAdmin>>;
const setRole = (userId: string, orgId: string, role: string) =>
  env.AUTH_DB.prepare("UPDATE member SET role = ? WHERE userId = ? AND organizationId = ?").bind(role, userId, orgId).run();

// ---- an in-memory copy of the billing tables ---------------------------------
interface Row { plan: PlanState["plan"]; status: string; customer: string | null; subscription: string | null; lastEvent: number }
let billing = new Map<string, Row>();
let sessions = new Map<string, string>(); // session id -> company
let events = new Set<string>();

const planRow = (orgId: string) => {
  const row = billing.get(orgId);
  const plan = row?.plan ?? "free";
  const limits = PLAN_LIMITS[plan];
  const { title, priceCents } = planState(plan, { ...limits });
  return {
    plan,
    title,
    price_cents: priceCents,
    monthly_calls: limits.calls,
    monthly_reports: limits.reports,
    monthly_import_rows: limits.import_rows,
    status: row?.status ?? null,
    stripe_customer_id: row?.customer ?? null,
    stripe_subscription_id: row?.subscription ?? null,
  };
};
const onPlan = (orgId: string, plan: PlanState["plan"], extra: Partial<Row> = {}) =>
  billing.set(orgId, { plan, status: "active", customer: null, subscription: null, lastEvent: 0, ...extra });

// ---- imports, just enough of them --------------------------------------------
let imports: { org: string; id: string; user: string; refused: string | null }[] = [];
let ordersWritten = 0;

beforeEach(() => {
  fake.reset();
  table.reset();
  billing = new Map();
  sessions = new Map();
  events = new Set();
  imports = [];
  ordersWritten = 0;
  fake.plan = (orgId) => [planRow(orgId)];
  fake.respond = (sql, p) => {
    if (sql.includes("UNION") && sql.includes("checkout_sessions")) {
      const org = sessions.get(p[0] as string) ?? [...billing].find(([, b]) => b.subscription === p[0])?.[0];
      return org ? [{ org_id: org }] : [];
    }
    if (sql.includes("INSERT INTO checkout_sessions")) {
      sessions.set(p[1] as string, p[0] as string);
      return [];
    }
    if (sql.includes("INSERT INTO stripe_events")) {
      if (events.has(p[1] as string)) return [];
      events.add(p[1] as string);
      return [{ event_id: p[1] }];
    }
    if (sql.includes("INSERT INTO company_billing")) {
      if (!billing.has(p[0] as string)) billing.set(p[0] as string, { plan: "free", status: "none", customer: null, subscription: null, lastEvent: 0 });
      return [];
    }
    if (sql.includes("FOR UPDATE") && sql.includes("company_billing")) {
      const b = billing.get(p[0] as string)!;
      return [{ plan: b.plan, status: b.status, stripe_subscription_id: b.subscription, last_event_created: b.lastEvent }];
    }
    if (sql.includes("UPDATE company_billing")) {
      const [org, plan, status, customer, subscription, lastEvent] = p as [string, PlanState["plan"], string, string, string, number];
      billing.set(org, { plan, status, customer, subscription, lastEvent });
      return [];
    }
    if (sql.includes("INSERT INTO imports")) {
      imports.push({ org: p[0] as string, id: p[1] as string, user: p[2] as string, refused: null });
      return [];
    }
    if (sql.includes("SELECT created_by, refused_reason")) {
      return imports.filter((i) => i.org === p[0] && i.id === p[1]).map((i) => ({ created_by: i.user, refused_reason: i.refused }));
    }
    if (sql.includes("UPDATE imports SET refused_reason")) {
      const found = imports.find((i) => i.org === p[0] && i.id === p[1]);
      if (found) found.refused ??= p[2] as string;
      return [];
    }
    if (sql.includes("INSERT INTO orders")) ordersWritten++;
    if (sql.includes("AS has")) return [{ has: true }];
    return /sales_reports|pg_advisory/.test(sql) ? table.answer(sql, p) : [];
  };
});

// ---- MCP calls ---------------------------------------------------------------
type Overrides = NonNullable<Parameters<typeof fetchWorker>[2]>;
type Who = Pick<Person, "token" | "orgId">;
const plans = (orgId: string): PlanSource => fixedPlans(() => planStateFrom(planRow(orgId)));

async function rpc(token: string, method: string, params: Record<string, unknown>, opts: { name?: string; capabilities?: Record<string, unknown>; overrides?: Overrides } = {}) {
  const res = await fetchWorker(
    `${BASE}/mcp`,
    {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": VERSION,
        "mcp-method": method,
        ...(opts.name ? { "mcp-name": opts.name } : {}),
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method,
        params: {
          ...params,
          _meta: {
            "io.modelcontextprotocol/protocolVersion": VERSION,
            "io.modelcontextprotocol/clientInfo": { name: "step-20-billing-test", version: "1.0.0" },
            "io.modelcontextprotocol/clientCapabilities": opts.capabilities ?? {},
          },
        },
      }),
    },
    opts.overrides,
  );
  expect(res.status).toBe(200);
  // `any` on purpose: each test reads the exact shape it expects.
  return (await res.json()) as { result?: any; error?: { code: number; message: string } };
}
const tool = async (me: Who, name: string, args: Record<string, unknown> = {}, overrides: Overrides = {}) =>
  (await rpc(me.token, "tools/call", { name, arguments: args }, { name, overrides: { plans: plans(me.orgId), ...overrides } })).result;
const text = (r: { content: { text: string }[] }) => r.content.map((c) => c.text).join("\n");
const listOrders = (me: Who, overrides?: Overrides) => tool(me, "list_orders", {}, overrides);
const usage = async (me: Who, overrides?: Overrides) => (await tool(me, "get_my_plan", {}, overrides)).structuredContent.usage as { meter: string; used: number; limit: number }[];

const limited = (calls: number): Overrides => ({ plans: fixedPlans(() => planState("free", { calls, reports: 0, import_rows: 0 })) });

describe("the monthly limit on tool calls", () => {
  it("refuses the call after the limit with a clear message and runs nothing; get_my_plan still answers", async () => {
    const me = await newAdmin();
    const two = limited(2);
    expect((await listOrders(me, two)).isError).toBeFalsy();
    expect((await listOrders(me, two)).isError).toBeFalsy();
    fake.calls = [];
    const refused = await listOrders(me, two);
    expect(refused.isError).toBe(true);
    expect(text(refused)).toContain("Plan limit: your company's Free plan includes 2 tool calls a month and 2 are used.");
    expect(text(refused)).toContain("starts again on");
    expect(text(refused)).toContain(`${BASE}/billing/upgrade?plan=pro&t=`);
    expect(fake.toolQueries()).toHaveLength(0);
    expect(fake.audit.at(-1)).toMatchObject({ orgId: me.orgId, action: "list_orders", outcome: "over_limit" });
    expect((await usage(me, two))[0]).toMatchObject({ meter: "calls", used: 2, limit: 2 });
  });

  it("twenty calls at once cannot pass a limit of five", async () => {
    const me = await newAdmin();
    const five = limited(5);
    const results = await Promise.all(Array.from({ length: 20 }, () => listOrders(me, five)));
    expect(results.filter((r) => !r.isError)).toHaveLength(5);
    expect(results.filter((r) => r.isError && text(r).startsWith("Plan limit:"))).toHaveLength(15);
    expect((await usage(me, five))[0]!.used).toBe(5);
  });

  it("is counted per company: one company's calls never use another's", async () => {
    const a = await newAdmin();
    const b = await newAdmin();
    await listOrders(a);
    await listOrders(a);
    await listOrders(a);
    expect((await usage(a))[0]!.used).toBe(3);
    expect((await usage(b))[0]!.used).toBe(0);
  });

  it("an upgrade takes effect on the very next call", async () => {
    const me = await newAdmin();
    let limit = 1;
    const changing: Overrides = { plans: fixedPlans(() => planState("free", { calls: limit, reports: 0, import_rows: 0 })) };
    await listOrders(me, changing);
    expect((await listOrders(me, changing)).isError).toBe(true);
    limit = 3;
    expect((await listOrders(me, changing)).isError).toBeFalsy();
  });

  it("fails closed: when the plan cannot be read, the tool does not run", async () => {
    const me = await newAdmin();
    const broken: Overrides = { plans: { state: async () => Promise.reject(new Error("database down")), list: async () => [] } };
    fake.calls = [];
    const result = await listOrders(me, broken);
    expect(result.isError).toBe(true);
    expect(text(result)).toContain("could not be checked");
    expect(fake.toolQueries()).toHaveLength(0);
  });

  it("a member is told to ask an admin, and gets no link anywhere", async () => {
    const me = await newAdmin();
    await setRole(me.userId, me.orgId, "member");
    const one = limited(1);
    await listOrders(me, one);
    const refused = await listOrders(me, one);
    expect(text(refused)).toContain("a company admin can upgrade");
    const plan = await tool(me, "get_my_plan", {}, one);
    expect(plan.structuredContent.upgrade).toBeUndefined();
    expect(JSON.stringify([plan, refused])).not.toContain("/billing/upgrade");
  });
});

describe("upgrade_plan", () => {
  const elicits = { elicitation: { url: {} } };
  const upgrade = (me: Who, capabilities: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) =>
    rpc(me.token, "tools/call", { name: "upgrade_plan", arguments: { plan: "pro" }, ...extra }, { name: "upgrade_plan", capabilities, overrides: { plans: plans(me.orgId) } });

  it("refuses a member", async () => {
    const me = await newAdmin();
    await setRole(me.userId, me.orgId, "member");
    const { result } = await upgrade(me);
    expect(result.isError).toBe(true);
    expect(text(result)).toContain("403");
    expect(JSON.stringify(result)).not.toContain("/billing/upgrade");
  });

  it("without URL elicitation gives the link to our own page, never to Stripe", async () => {
    const me = await newAdmin();
    const { result } = await upgrade(me);
    expect(result.structuredContent).toMatchObject({ plan: "pro", status: "open_link" });
    expect(result.structuredContent.url.startsWith(`${BASE}/billing/upgrade?plan=pro&t=`)).toBe(true);
  });

  it("with URL elicitation asks the app to open the page, and believes only the webhook", async () => {
    const me = await newAdmin();
    const { result: ask } = await upgrade(me, elicits);
    expect(ask.resultType).toBe("input_required");
    expect(ask.inputRequests.open.params).toMatchObject({ mode: "url" });
    expect(ask.inputRequests.open.params.url).toContain("/billing/upgrade?plan=pro");
    const answered = (action: string) => ({ inputResponses: { open: { action } }, requestState: ask.requestState });
    const { result: declined } = await upgrade(me, elicits, answered("decline"));
    expect(declined.structuredContent).toMatchObject({ status: "open_link" });
    const { result: early } = await upgrade(me, elicits, answered("accept"));
    expect(early.structuredContent).toMatchObject({ status: "not_confirmed_yet" });
    onPlan(me.orgId, "pro");
    const { result: done } = await upgrade(me, elicits, answered("accept"));
    expect(done.structuredContent).toMatchObject({ status: "upgraded" });
  });

  it("is not offered where selling is not allowed (UPGRADE_LINKS off), and no refusal links to checkout", async () => {
    const me = await newAdmin();
    const off: Overrides = { ...limited(1), vars: { UPGRADE_LINKS: "off" } };
    const { result } = await rpc(me.token, "tools/list", {}, { overrides: off });
    const names = result.tools.map((t: { name: string }) => t.name);
    expect(names).toContain("get_my_plan");
    expect(names).not.toContain("upgrade_plan");
    await listOrders(me, off);
    const refused = await listOrders(me, off);
    expect(text(refused)).toContain("A different plan is needed");
    expect(text(refused)).not.toContain("http");
  });
});

// ---- the upgrade page --------------------------------------------------------
function fakeStripe() {
  const checkouts: CheckoutRequest[] = [];
  const portals: string[] = [];
  const real = stripeGateway("sk_test_unused", WEBHOOK_SECRET);
  const state = { subscription: { id: "sub_test_1234567", customerId: "cus_test_1234567", status: "active", lookupKey: "stockroom_pro_monthly" } };
  const gateway: PaymentGateway = {
    createCheckout: async (request) => {
      checkouts.push(request);
      return { id: `cs_test_made${checkouts.length}00000`, url: "https://checkout.stripe.com/c/pay/test" };
    },
    createPortal: async (customerId) => {
      portals.push(customerId);
      return "https://billing.stripe.com/p/session/test";
    },
    getSubscription: async () => state.subscription,
    readEvent: real.readEvent, // Stripe's own signature check
  };
  return { gateway, checkouts, portals, state };
}
type FakeStripe = ReturnType<typeof fakeStripe>;

// The same secret the Worker signs links with in vitest.config.ts.
const linkFor = async (who: Person, at = Date.now()) =>
  upgradeLinks("test-confirm-secret-test-confirm-secret-0123456789", BASE, () => at).url(who, "pro");
const visit = (link: string, orgId: string, cookie: string | undefined, stripe: FakeStripe, init: RequestInit = {}) =>
  fetchWorker(
    link,
    { redirect: "manual", ...init, headers: { ...(cookie ? { cookie } : {}), ...(init.headers as Record<string, string> | undefined) } },
    { plans: plans(orgId), gateway: stripe.gateway },
  );
const submit: RequestInit = { method: "POST", headers: { origin: BASE, "content-type": "application/x-www-form-urlencoded" }, body: "" };

describe("the upgrade page", () => {
  it("refuses a changed or expired link", async () => {
    const me = await newAdmin();
    const other = await newAdmin();
    const stripe = fakeStripe();
    // Another company's payload with my link's signature.
    const theirs = (await linkFor(other)).split("t=")[1]!.split(".")[0];
    const forged = (await linkFor(me)).replace(/t=[^.]+/, `t=${theirs}`);
    expect((await visit(forged, me.orgId, me.cookie, stripe)).status).toBe(400);
    expect((await visit(await linkFor(me, Date.now() - 31 * 60_000), me.orgId, me.cookie, stripe)).status).toBe(400);
  });

  it("asks a signed-out visitor to sign in, and refuses another account", async () => {
    const me = await newAdmin();
    const other = await newAdmin();
    const stripe = fakeStripe();
    const link = await linkFor(me);
    const out = await visit(link, me.orgId, undefined, stripe);
    expect(await out.text()).toContain("Sign in to manage billing");
    const wrong = await visit(link, me.orgId, other.cookie, stripe);
    expect(wrong.status).toBe(403);
    expect(await wrong.text()).toContain("another account");
    expect((await visit(link, me.orgId, other.cookie, stripe, submit)).status).toBe(403);
    expect(stripe.checkouts).toHaveLength(0);
  });

  it("refuses a person who is no longer an admin", async () => {
    const me = await newAdmin();
    const stripe = fakeStripe();
    const link = await linkFor(me);
    await setRole(me.userId, me.orgId, "member");
    const res = await visit(link, me.orgId, me.cookie, stripe, submit);
    expect(res.status).toBe(403);
    expect(await res.text()).toContain("Admins only");
    expect(stripe.checkouts).toHaveLength(0);
  });

  it("creates a Checkout session only for the admin's own POST, and records it against that company", async () => {
    const me = await newAdmin();
    const stripe = fakeStripe();
    const link = await linkFor(me);
    const shown = await visit(link, me.orgId, me.cookie, stripe);
    expect(await shown.text()).toContain("$29");
    expect(shown.headers.get("content-security-policy")).toContain("https://checkout.stripe.com");
    // A real browser sends `Origin: null` on the form post under "no-referrer",
    // which this page would refuse. Tests set Origin by hand, so pin the header.
    expect(shown.headers.get("referrer-policy")).toBe("same-origin");
    const elsewhere = await visit(link, me.orgId, me.cookie, stripe, { method: "POST", headers: { origin: "https://evil.example" } });
    expect(elsewhere.status).toBe(403);
    expect(stripe.checkouts).toHaveLength(0);
    const res = await visit(link, me.orgId, me.cookie, stripe, submit);
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toContain("checkout.stripe.com");
    expect(stripe.checkouts).toEqual([expect.objectContaining({ plan: "pro" })]);
    expect([...sessions.values()]).toEqual([me.orgId]);
  });

  it("sends a company that already pays to Stripe's portal instead of a second subscription", async () => {
    const me = await newAdmin();
    const stripe = fakeStripe();
    onPlan(me.orgId, "pro", { customer: "cus_test_1234567", subscription: "sub_test_1234567" });
    const res = await visit(await linkFor(me), me.orgId, me.cookie, stripe, submit);
    expect(res.status).toBe(303);
    expect(stripe.portals).toEqual(["cus_test_1234567"]);
    expect(stripe.checkouts).toHaveLength(0);
  });

  it("publishes a privacy policy and terms without sign-in", async () => {
    for (const [path, words] of [["/privacy", "Privacy policy"], ["/terms", "Terms of use"]] as const) {
      const res = await fetchWorker(`${BASE}${path}`, {});
      expect(res.status).toBe(200);
      expect(await res.text()).toContain(words);
    }
  });
});

// ---- the webhook -------------------------------------------------------------
interface EventSpec { id: string; type?: string; created: number; object: Record<string, unknown>; livemode?: boolean }
async function post(spec: EventSpec, stripe: FakeStripe, secret = WEBHOOK_SECRET, change: (body: string) => string = (b) => b) {
  const payload = JSON.stringify({ id: spec.id, object: "event", type: spec.type ?? "checkout.session.completed", created: spec.created, livemode: spec.livemode ?? false, data: { object: spec.object } });
  const signature = await Stripe.webhooks.generateTestHeaderStringAsync({ payload, secret, cryptoProvider: Stripe.createSubtleCryptoProvider() });
  const res = await fetchWorker(`${BASE}/stripe/webhook`, { method: "POST", headers: { "stripe-signature": signature }, body: change(payload) }, { gateway: stripe.gateway });
  return { status: res.status, ...((await res.json()) as { result: string }) };
}
const paid = (session: string, extra: Record<string, unknown> = {}) => ({ id: session, subscription: "sub_test_1234567", ...extra });

describe("Stripe's webhook", () => {
  it("refuses a missing, wrong or tampered signature, and a live event", async () => {
    const stripe = fakeStripe();
    const me = await newAdmin();
    sessions.set("cs_test_mine000001", me.orgId);
    const unsigned = await fetchWorker(`${BASE}/stripe/webhook`, { method: "POST", body: "{}" }, { gateway: stripe.gateway });
    expect(unsigned.status).toBe(400);
    const event = { id: "evt_test_sig00001", created: 10, object: paid("cs_test_mine000001") };
    expect(await post(event, stripe, "whsec_somebody_else")).toMatchObject({ status: 400, result: "bad_signature" });
    const tampered = await post(event, stripe, WEBHOOK_SECRET, (body) => body.replace("cs_test_mine000001", "cs_test_mine000002"));
    expect(tampered).toMatchObject({ status: 400, result: "bad_signature" });
    expect(await post({ ...event, livemode: true }, stripe)).toMatchObject({ status: 400, result: "live_event_refused" });
    expect(billing.size).toBe(0);
  });

  it("takes the company from our own record of the session, never from metadata that names another company", async () => {
    const stripe = fakeStripe();
    const a = await newAdmin();
    const b = await newAdmin();
    sessions.set("cs_test_companyA01", a.orgId);
    const forged = paid("cs_test_companyA01", { metadata: { orgId: b.orgId }, client_reference_id: b.orgId });
    expect(await post({ id: "evt_test_meta0001", created: 10, object: forged }, stripe)).toMatchObject({ status: 200, result: "changed" });
    expect(billing.get(a.orgId)).toMatchObject({ plan: "pro", subscription: "sub_test_1234567" });
    expect(billing.has(b.orgId)).toBe(false);
    // The audit row is written inside company A's transaction.
    const audit = fake.calls.find((c) => c.text.includes("INSERT INTO audit_log"));
    expect(audit?.params).toEqual(expect.arrayContaining([a.orgId, "service:stripe-webhook", "billing.plan_change"]));
    expect((await tool(a, "get_my_plan")).structuredContent).toMatchObject({ plan: "pro", status: "active" });
    expect((await tool(b, "get_my_plan")).structuredContent).toMatchObject({ plan: "free" });
  });

  it("does nothing for a session the server never created", async () => {
    const stripe = fakeStripe();
    const result = await post({ id: "evt_test_unknown1", created: 10, object: paid("cs_test_notOurs001") }, stripe);
    expect(result).toMatchObject({ status: 200, result: "unknown_reference" });
    expect(billing.size).toBe(0);
  });

  it("counts a repeated event once, and ignores one older than the change already made", async () => {
    const stripe = fakeStripe();
    const me = await newAdmin();
    sessions.set("cs_test_order00001", me.orgId);
    const first = { id: "evt_test_order001", created: 100, object: paid("cs_test_order00001") };
    expect(await post(first, stripe)).toMatchObject({ result: "changed" });
    expect(await post(first, stripe)).toMatchObject({ status: 200, result: "duplicate" });
    stripe.state.subscription = { ...stripe.state.subscription, status: "canceled" };
    const about = { object: { id: "sub_test_1234567" } };
    expect(await post({ id: "evt_test_order002", type: "customer.subscription.updated", created: 50, ...about }, stripe)).toMatchObject({ status: 200, result: "stale" });
    expect(billing.get(me.orgId)!.plan).toBe("pro");
    expect(await post({ id: "evt_test_order003", type: "customer.subscription.deleted", created: 200, ...about }, stripe)).toMatchObject({ result: "changed" });
    expect(billing.get(me.orgId)).toMatchObject({ plan: "free", status: "canceled" });
  });

  it("answers 500 when it cannot save, so Stripe sends the event again", async () => {
    const stripe = fakeStripe();
    const me = await newAdmin();
    sessions.set("cs_test_down000001", me.orgId);
    const respond = fake.respond;
    fake.respond = (sql, p, db) => {
      if (sql.includes("INSERT INTO stripe_events")) throw new Error("connection lost");
      return respond(sql, p, db);
    };
    expect(await post({ id: "evt_test_down0001", created: 10, object: paid("cs_test_down000001") }, stripe)).toMatchObject({ status: 500 });
  });
});

// ---- paid work: reports and imports ------------------------------------------
const csvOf = (rows: number) => ["customer,product,quantity,order_date", ...Array.from({ length: rows }, () => "City Mart,Sella Rice 5kg,2,2026-01-15")].join("\n");

describe("paid work", () => {
  it("a free company cannot start a report or an import, and nothing is queued or run", async () => {
    const me = await newAdmin();
    const report = await tool(me, "start_sales_report", { year: 2026 });
    expect(report.isError).toBe(true);
    expect(text(report)).toContain("year-end reports are not included in your company's Free plan");
    const imported = await tool(me, "bulk_import_orders", { csv: csvOf(3) });
    expect(text(imported)).toContain("imported rows are not included");
    expect(fake.runs).toHaveLength(0);
    expect(fake.sent).toHaveLength(0);
    expect(imports).toHaveLength(0);
  });

  it("asks first when a job takes a tenth of the month or more, and counts it once", async () => {
    const me = await newAdmin();
    onPlan(me.orgId, "pro"); // 10 reports a month: one is a tenth
    const first = await tool(me, "start_sales_report", { year: 2026 });
    expect(first.structuredContent).toMatchObject({ status: "needs_confirmation", type_this: "RUN" });
    expect(fake.runs).toHaveLength(0);
    const done = await saidYes((args) => tool(me, "start_sales_report", args), { year: 2026 });
    expect(done.structuredContent).toMatchObject({ year: 2026, already_started: false });
    await saidYes((args) => tool(me, "start_sales_report", args), { year: 2026 });
    expect(fake.runs).toHaveLength(1);
    expect((await usage(me))[1]).toMatchObject({ meter: "reports", used: 1, limit: 10 });
  });

  it("counts imported rows, and the same file only once", async () => {
    const me = await newAdmin();
    onPlan(me.orgId, "pro"); // 2000 rows: 3 is a small share, no question asked
    const first = await tool(me, "bulk_import_orders", { csv: csvOf(3) });
    expect(first.structuredContent).toMatchObject({ total_rows: 3 });
    await tool(me, "bulk_import_orders", { csv: csvOf(3) });
    expect((await usage(me))[2]).toMatchObject({ meter: "import_rows", used: 3, limit: 2000 });
  });
});

describe("a cancelled plan stops work that was already queued", () => {
  it("an import waiting in the queue writes no order", async () => {
    const me = await newAdmin();
    onPlan(me.orgId, "pro");
    await tool(me, "bulk_import_orders", { csv: csvOf(3) });
    const message = fake.sent[0] as ImportMessage;
    onPlan(me.orgId, "free", { status: "canceled" }); // the webhook ran meanwhile
    const batch = createMessageBatch("learn-mcp-step-20-order-imports", [{ id: "cancel-1", timestamp: new Date(), attempts: 1, body: message }]);
    const ctx = createExecutionContext();
    await consumeImports(batch, env, fakeDatabases);
    expect((await getQueueResult(batch, ctx)).explicitAcks).toHaveLength(1);
    expect(ordersWritten).toBe(0);
    expect(imports[0]!.refused).toBe(NO_PLAN);
    expect(fake.calls.some((c) => c.text.includes("INSERT INTO audit_log") && c.params.includes("over_limit"))).toBe(true);
  });

  describe("the report Workflow", () => {
    beforeAll(() => {
      reportWorkflowDeps.makeDatabases = () => fakeDatabases;
    });
    afterAll(async () => {
      const { viaHyperdrive } = await import("../src/databases");
      reportWorkflowDeps.makeDatabases = viaHyperdrive;
    });

    it("stops before reading when the plan was cancelled after the report was started", async () => {
      await using engine = await introspectWorkflow(introspectable);
      const me = await newAdmin();
      // The tool saw a paid plan; by the time the run checks, it is free.
      const atStart: Overrides = { ...REAL_RUNS, plans: fixedPlans(() => planState("team", { ...PLAN_LIMITS.team })) };
      const started = await tool(me, "start_sales_report", { year: 2026 }, atStart);
      expect(started.isError, text(started)).toBeFalsy();
      const [run] = await engine.get();
      await run!.waitForStatus("complete");
      expect(await run!.getOutput()).toMatchObject({ status: "refused", reason: REASONS.planLost });
      expect(table.pageReads).toBe(0);
      expect(table.rows[0]).toMatchObject({ status: "refused", stop_reason: REASONS.planLost });
    });
  });
});
