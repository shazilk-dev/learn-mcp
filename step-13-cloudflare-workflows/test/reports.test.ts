// Step 13: the report Workflow, run by the REAL Workflows engine inside the
// test runtime (Cloudflare's Vitest plugin), started and approved through the
// real tools (real sign-in, real D1), with the recording fake database.
//
// The test controls the engine with introspection: it can make a step fail
// (to prove the retry), skip the retry waits, time out the approval wait, and
// look at each step's saved result. The SQL itself runs against a real
// Postgres in test/sql/reports.test.ts.
import { introspectWorkflow } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Row } from "../src/db";
import { REASONS } from "../src/report-rules";
import { reportWorkflowDeps } from "../src/report-workflow";
import { buildReport, quarterRange } from "../src/reports";
import { fake, fakeDatabases } from "./fake-db";
import { signUpAndConnect } from "./oauth";
import { outsideTransaction, queryProblems } from "./query-rules";
import { fetchWorker } from "./worker";

const VERSION = "2026-07-28";
const REAL_RUNS = { reports: env.SALES_REPORTS };

let people = 0;
async function newAdmin() {
  const { token } = await signUpAndConnect(`report${++people}@example.com`, `Report ${people}`);
  // The person's own company, made at sign-up: they are its admin.
  const row = await env.AUTH_DB.prepare(
    "SELECT m.userId AS userId, m.organizationId AS orgId FROM member m JOIN user u ON u.id = m.userId WHERE u.email = ? ORDER BY m.createdAt LIMIT 1",
  )
    .bind(`report${people}@example.com`)
    .first<{ userId: string; orgId: string }>();
  return { token, ...row! };
}
const setRole = (userId: string, orgId: string, role: string) =>
  env.AUTH_DB.prepare("UPDATE member SET role = ? WHERE userId = ? AND organizationId = ?").bind(role, userId, orgId).run();

async function tool(token: string, name: string, args: Record<string, unknown> = {}, overrides = REAL_RUNS) {
  const res = await fetchWorker(
    "https://example.com/mcp",
    {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": VERSION,
        "mcp-method": "tools/call",
        "mcp-name": name,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name,
          arguments: args,
          _meta: {
            "io.modelcontextprotocol/protocolVersion": VERSION,
            "io.modelcontextprotocol/clientInfo": { name: "step-13-reports-test", version: "1.0.0" },
            "io.modelcontextprotocol/clientCapabilities": {},
          },
        },
      }),
    },
    overrides,
  );
  expect(res.status).toBe(200);
  // `any` on purpose: each test reads the exact shape it expects.
  return ((await res.json()) as { result: { isError?: boolean; content: { text: string }[]; structuredContent?: any } }).result;
}
const text = (r: { content: { text: string }[] }) => r.content.map((c) => c.text).join("\n");

// ---- A tiny in-memory sales_reports table, answering the report SQL ----------
let reports: Row[] = [];
let quarterReads = 0;
const at = (org: unknown, id: unknown) => reports.find((r) => r.org_id === org && r.report_id === id);
const move = (org: unknown, id: unknown, from: string[], change: Row) => {
  const r = at(org, id);
  if (r && from.includes(String(r.status))) Object.assign(r, change);
  return [];
};

function answer(sql: string, p: unknown[]): Row[] {
  if (sql.includes("pg_advisory_xact_lock")) return [];
  if (sql.includes("INSERT INTO sales_reports")) {
    reports.push({ org_id: p[0], report_id: p[1], year: p[2], requested_by: p[3], status: "running", current_step: "starting", report: null, approved_by: null, stop_reason: null, created_at: `2026-12-10T00:00:${String(reports.length).padStart(2, "0")}Z`, published_at: null });
    return [];
  }
  if (sql.includes("SELECT report_id FROM sales_reports")) {
    return reports.filter((r) => r.org_id === p[0] && r.year === p[1] && ["running", "awaiting_approval"].includes(String(r.status)));
  }
  if (sql.includes("SELECT requested_by, status FROM sales_reports")) return reports.filter((r) => r.org_id === p[0] && r.report_id === p[1]);
  if (sql.includes("FROM sales_reports") && sql.includes("LIMIT 1")) {
    return reports.filter((r) => r.org_id === p[0] && (p[1] === null || r.report_id === p[1])).slice(-1);
  }
  if (sql.includes("SET current_step = $3")) return move(p[0], p[1], ["running"], { current_step: p[2] });
  if (sql.includes("status = 'awaiting_approval', current_step")) return move(p[0], p[1], ["running"], { report: JSON.parse(String(p[2])), status: "awaiting_approval", current_step: "waiting for an admin to approve" });
  if (sql.includes("status = 'published'")) return move(p[0], p[1], ["awaiting_approval"], { status: "published", approved_by: p[2], current_step: "published", published_at: "2026-12-10T01:00:00Z" });
  if (sql.includes("SET status = $3, stop_reason = $4")) return move(p[0], p[1], ["running", "awaiting_approval"], { status: p[2], stop_reason: p[3], current_step: p[4] });
  // One quarter of fake sales: the first month of the quarter only.
  const month = typeof p[1] === "string" ? p[1].slice(0, 7) : "";
  if (sql.includes("to_char(o.order_date, 'YYYY-MM') AS month")) {
    quarterReads++;
    return [{ month, orders: 2, revenue: 1000 }];
  }
  if (sql.includes("FROM order_items i") && sql.includes("p.name")) return [{ id: 1, name: "Sella Rice 5kg", quantity: 4, revenue: 600 }, { id: 2, name: "Desi Ghee 1kg", quantity: 1, revenue: 400 }];
  if (sql.includes("c.name")) return [{ id: 4, name: "City Mart", orders: 2, revenue: 1000 }];
  return [];
}

beforeAll(() => {
  // The run reaches "Neon" through the same recording fake as the tools.
  reportWorkflowDeps.makeDatabases = () => fakeDatabases;
});
afterAll(async () => {
  const { viaHyperdrive } = await import("../src/databases");
  reportWorkflowDeps.makeDatabases = viaHyperdrive;
});
beforeEach(() => {
  fake.reset();
  reports = [];
  quarterReads = 0;
  fake.respond = answer;
});

// Starts a report through the tool and returns its id and the engine's handle on the run.
async function start(token: string, year = 2026) {
  const result = await tool(token, "start_sales_report", { year });
  expect(result.isError, text(result)).toBeFalsy();
  return result.structuredContent.report_id as string;
}

describe("the pure parts", () => {
  it("splits a year into four quarters with no gaps", () => {
    expect([1, 2, 3, 4].map((q) => quarterRange(2026, q as 1 | 2 | 3 | 4))).toEqual([
      { from: "2026-01-01", to: "2026-04-01" },
      { from: "2026-04-01", to: "2026-07-01" },
      { from: "2026-07-01", to: "2026-10-01" },
      { from: "2026-10-01", to: "2027-01-01" },
    ]);
  });

  it("adds the same product up across quarters, keeps all 12 months and is the same whatever order the pages come in", () => {
    const page = (quarter: 1 | 2 | 3 | 4, month: string, revenue: number) => ({
      quarter,
      months: [{ month, orders: 1, revenue }],
      products: [{ id: 7, name: "Rice", quantity: 1, revenue }, { id: 10 + quarter, name: `Only Q${quarter}`, quantity: 1, revenue: revenue / 2 }],
      customers: [{ id: 3, name: "City Mart", orders: 1, revenue }],
    });
    const pages = [page(1, "2026-01", 100.1), page(3, "2026-08", 300.2)];
    const report = buildReport(2026, pages);
    expect(report.months).toHaveLength(12);
    expect(report.months.find((m) => m.month === "2026-05")).toEqual({ month: "2026-05", orders: 0, revenue: 0 });
    expect(report.total_revenue).toBe(400.3);
    expect(report.best_month).toBe("2026-08");
    expect(report.top_products[0]).toEqual({ name: "Rice", quantity: 2, revenue: 400.3 });
    expect(report.top_customers).toEqual([{ name: "City Mart", orders: 2, revenue: 400.3 }]);
    expect(buildReport(2026, [...pages].reverse())).toEqual(report);
    expect(buildReport(2026, []).best_month).toBeNull();
  });
});

describe("a report run, start to publish", () => {
  it("starts at once with a run id, reads four quarters, waits for approval, and publishes after approve_report", async () => {
    await using engine = await introspectWorkflow(env.SALES_REPORTS);
    const me = await newAdmin();
    const id = await start(me.token);
    const [run] = await engine.get();
    expect(run).toBeDefined();

    // It stops at the approval wait: the report is saved, nothing is published.
    const saved = await run!.waitForStepResult({ name: "save report" });
    expect(saved).toBe("saved");
    expect(quarterReads).toBe(4);
    expect(at(me.orgId, id)).toMatchObject({ status: "awaiting_approval", requested_by: me.userId });

    const waiting = await tool(me.token, "get_report_status", { report_id: id });
    expect(waiting.structuredContent).toMatchObject({ status: "awaiting_approval", finished: false, year: 2026, currency: "PKR" });
    expect(waiting.structuredContent.report.total_revenue).toBe(4000);
    expect(waiting.structuredContent.report.top_products[0]).toEqual({ name: "Sella Rice 5kg", quantity: 16, revenue: 2400 });
    expect(text(waiting)).toContain("approve_report");

    const approved = await tool(me.token, "approve_report", { report_id: id });
    expect(approved.structuredContent).toEqual({ report_id: id, approval_sent: true });
    await run!.waitForStatus("complete");
    expect(await run!.getOutput()).toEqual({ status: "published", approvedBy: me.userId });

    const done = await tool(me.token, "get_report_status", {});
    expect(done.structuredContent).toMatchObject({ report_id: id, status: "published", finished: true, next_step: "Published. Nothing more to do." });

    // Every query the RUN made (not only the tools) had the company filter and
    // ran inside a forTenant transaction.
    expect(queryProblems(fake.calls.filter((c) => !/^(BEGIN|COMMIT|ROLLBACK)$/.test(c.text) && !c.text.includes("set_config(")), me.orgId)).toEqual([]);
    expect(outsideTransaction(fake.calls)).toEqual([]);
  });

  it("passes the tenant envelope (company, user, request; never a role) as the run's params", async () => {
    const created: { id: string; params: any }[] = [];
    const recording = { create: async (o: { id: string; params: unknown }) => void created.push(o as { id: string; params: any }), get: env.SALES_REPORTS.get.bind(env.SALES_REPORTS) };
    const me = await newAdmin();
    const result = await tool(me.token, "start_sales_report", { year: 2025 }, { reports: recording as never });
    expect(created).toHaveLength(1);
    expect(created[0]!.id).toBe(result.structuredContent.report_id);
    expect(Object.keys(created[0]!.params.envelope).sort()).toEqual(["orgId", "requestId", "userId"]);
    expect(created[0]!.params).toMatchObject({ envelope: { orgId: me.orgId, userId: me.userId }, reportId: created[0]!.id, year: 2025 });
  });

  it("returns the run that is already open for the same year instead of starting a second one", async () => {
    await using engine = await introspectWorkflow(env.SALES_REPORTS);
    const me = await newAdmin();
    const first = await start(me.token);
    const again = await tool(me.token, "start_sales_report", { year: 2026 });
    expect(again.structuredContent).toEqual({ report_id: first, year: 2026, already_started: true });
    expect(await engine.get()).toHaveLength(1);
  });
});

describe("retries and failures", () => {
  it("retries a failed step: Q2 fails once, the run carries on and the finished quarters are not read again", async () => {
    await using engine = await introspectWorkflow(env.SALES_REPORTS);
    await engine.modifyAll(async (m) => {
      await m.disableRetryDelays();
      await m.mockStepError({ name: "read Q2" }, new Error("Neon timeout"), 1);
    });
    const me = await newAdmin();
    await start(me.token);
    const [run] = await engine.get();
    expect(await run!.waitForStepResult({ name: "save report" })).toBe("saved");
    // Q1, Q3 and Q4 once each, Q2 once (its first try was the mocked failure).
    expect(quarterReads).toBe(4);
  });

  it("records WHERE it failed, in plain words, when a step runs out of retries", async () => {
    await using engine = await introspectWorkflow(env.SALES_REPORTS);
    await engine.modifyAll(async (m) => {
      await m.disableRetryDelays();
      await m.mockStepError({ name: "read Q3" }, new Error("Neon timeout"));
    });
    const me = await newAdmin();
    const id = await start(me.token);
    const [run] = await engine.get();
    await run!.waitForStatus("errored");
    const status = await tool(me.token, "get_report_status", { report_id: id });
    expect(status.structuredContent).toMatchObject({ status: "failed", finished: true, stop_reason: REASONS.failed("reading Q3 of 2026") });
    expect(status.structuredContent.next_step).toContain("start_sales_report");
    expect(text(status)).not.toContain("Neon timeout"); // the raw error stays in the logs
  });

  it("ends as expired when nobody approves in time", async () => {
    await using engine = await introspectWorkflow(env.SALES_REPORTS);
    await engine.modifyAll(async (m) => {
      await m.forceEventTimeout({ name: "wait for approval" });
    });
    const me = await newAdmin();
    const id = await start(me.token);
    const [run] = await engine.get();
    await run!.waitForStatus("complete");
    expect(await run!.getOutput()).toEqual({ status: "expired", reason: REASONS.expired });
    expect(at(me.orgId, id)).toMatchObject({ status: "expired" });
  });
});

describe("authority at run time", () => {
  it("does NOT publish when the approver is demoted between the approval and the publish step", async () => {
    await using engine = await introspectWorkflow(env.SALES_REPORTS);
    // The first try of "publish report" fails (as a crash would), so the retry
    // comes 10 seconds later. The approver is demoted in that window.
    await engine.modifyAll(async (m) => {
      await m.mockStepError({ name: "publish report" }, new Error("connection lost"), 1);
    });
    const me = await newAdmin();
    const id = await start(me.token);
    const [run] = await engine.get();
    await run!.waitForStepResult({ name: "save report" });

    const approved = await tool(me.token, "approve_report", { report_id: id });
    expect(approved.isError, text(approved)).toBeFalsy(); // they WERE an admin when they approved
    await setRole(me.userId, me.orgId, "member");

    await run!.waitForStatus("complete");
    expect(await run!.getOutput()).toEqual({ status: "refused", reason: REASONS.approverLost });
    expect(at(me.orgId, id)).toMatchObject({ status: "refused", approved_by: null, published_at: null, stop_reason: REASONS.approverLost });
  }, 40_000);

  it("refuses to save the report when the starter lost admin right after starting it", async () => {
    await using engine = await introspectWorkflow(env.SALES_REPORTS);
    await engine.modifyAll(async (m) => {
      await m.mockStepError({ name: "read Q1" }, new Error("slow"), 1);
    });
    const me = await newAdmin();
    const id = await start(me.token);
    await setRole(me.userId, me.orgId, "member");
    const [run] = await engine.get();
    await run!.waitForStatus("complete");
    expect((await run!.getOutput()) as { status: string }).toMatchObject({ status: "refused" });
    expect(at(me.orgId, id)).toMatchObject({ status: "refused", report: null });
  }, 40_000);

  it("only admins start and approve; a member sees the status but not the report before it is published", async () => {
    await using engine = await introspectWorkflow(env.SALES_REPORTS);
    const me = await newAdmin();
    const id = await start(me.token);
    const [run] = await engine.get();
    await run!.waitForStepResult({ name: "save report" });

    await setRole(me.userId, me.orgId, "member");
    const startAsMember = await tool(me.token, "start_sales_report", { year: 2025 });
    expect(startAsMember.isError).toBe(true);
    expect(text(startAsMember)).toContain("Only a company admin");
    const approveAsMember = await tool(me.token, "approve_report", { report_id: id });
    expect(approveAsMember.isError).toBe(true);
    const status = await tool(me.token, "get_report_status", { report_id: id });
    expect(status.structuredContent.status).toBe("awaiting_approval");
    expect(status.structuredContent.report).toBeUndefined();
    expect(at(me.orgId, id)).toMatchObject({ status: "awaiting_approval" });
  });

  it("does not approve a report that is still running, or one that already ended", async () => {
    const me = await newAdmin();
    reports.push({ org_id: me.orgId, report_id: "11111111-1111-4111-8111-111111111111", year: 2024, requested_by: me.userId, status: "running", current_step: "reading Q2 of 2024", report: null, created_at: "x" });
    reports.push({ org_id: me.orgId, report_id: "22222222-2222-4222-8222-222222222222", year: 2023, requested_by: me.userId, status: "expired", current_step: "expired", report: null, created_at: "x" });
    const early = await tool(me.token, "approve_report", { report_id: "11111111-1111-4111-8111-111111111111" }, {} as never);
    expect(text(early)).toContain("not ready yet (now: reading Q2 of 2024)");
    const late = await tool(me.token, "approve_report", { report_id: "22222222-2222-4222-8222-222222222222" }, {} as never);
    expect(text(late)).toContain("already expired");
    expect(fake.events).toEqual([]);
  });
});

describe("tenant isolation", () => {
  it("another company's run id finds nothing: no status, no approval, no event sent", async () => {
    await using engine = await introspectWorkflow(env.SALES_REPORTS);
    const a = await newAdmin();
    const b = await newAdmin();
    expect(a.orgId).not.toBe(b.orgId);
    const id = await start(a.token);
    const [run] = await engine.get();
    await run!.waitForStepResult({ name: "save report" });

    const peek = await tool(b.token, "get_report_status", { report_id: id });
    expect(peek.isError).toBe(true);
    expect(text(peek)).toContain("No report with that id in your company");
    const steal = await tool(b.token, "approve_report", { report_id: id });
    expect(steal.isError).toBe(true);
    expect(text(steal)).toContain("No report with that id in your company");
    // B's "latest report" is not A's either.
    expect(text(await tool(b.token, "get_report_status", {}))).toContain("Nobody in your company has started a report yet");

    // A's run is untouched: still waiting. B's attempts were only lookups, run
    // as B's OWN company (so they could never match A's row); B changed nothing.
    expect(at(a.orgId, id)).toMatchObject({ status: "awaiting_approval" });
    const asB = fake.calls.filter((c) => c.params[0] === b.orgId && c.text.includes("sales_reports"));
    expect(asB.length).toBeGreaterThan(0);
    for (const call of asB) expect(call.text).toMatch(/^\s*SELECT/);
  });

  it("a run whose envelope names someone who did not start it does nothing", async () => {
    await using engine = await introspectWorkflow(env.SALES_REPORTS);
    const a = await newAdmin();
    const b = await newAdmin();
    const id = await start(a.token);
    const [first] = await engine.get();
    await first!.waitForStepResult({ name: "save report" });
    // A forged run: B's identity, A's report id, A's company.
    const forged = crypto.randomUUID();
    await env.SALES_REPORTS.create({ id: forged, params: { envelope: { orgId: a.orgId, userId: b.userId, requestId: "forged" }, reportId: id, year: 2026 } });
    const runs = await engine.get();
    const second = runs.find((r) => r !== first)!;
    await second.waitForStatus("complete");
    expect(await second.getOutput()).toEqual({ status: "unknown_report", reason: REASONS.unknown });
    expect(at(a.orgId, id)).toMatchObject({ status: "awaiting_approval" });
  });
});
