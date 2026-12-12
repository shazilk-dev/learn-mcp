// Step 14: the sales report as an MCP TASK (io.modelcontextprotocol/tasks),
// run by the REAL Workflows engine in the test runtime, through the real
// sign-in and the real MCP endpoint, with the in-memory report table
// (test/report-table.ts) standing in for Neon. The SQL itself is tested
// against a real Postgres in test/sql/reports.test.ts, and the cross-company
// checks again in tests/tenancy/sql/cross-tenant.test.ts.
import { introspectWorkflow } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFinished } from "vitest";
import { CONFIRM_EVENT, CONFIRM_WINDOW, REASONS } from "../src/report-rules";
import { reportWorkflowDeps } from "../src/report-workflow";
import { INPUT_KEY, POLL_INTERVAL_MS, TASKS_EXTENSION } from "../src/task-rules";
import { fake, fakeDatabases } from "./fake-db";
import { signUpAndConnect } from "./oauth";
import { table } from "./report-table";
import { fetchWorker } from "./worker";

const VERSION = "2026-07-28";
const REAL_RUNS = { reports: exports.SalesReportWorkflow };
// Test-only binding (vitest.config.ts) that introspectWorkflow() accepts.
const introspectable = (env as unknown as { REPORTS_INTROSPECT: Workflow }).REPORTS_INTROSPECT;
const { at, reportRow } = table;

let people = 0;
async function newAdmin() {
  const { token } = await signUpAndConnect(`task${++people}@example.com`, `Task ${people}`);
  const row = await env.AUTH_DB.prepare(
    "SELECT m.userId AS userId, m.organizationId AS orgId FROM member m JOIN user u ON u.id = m.userId WHERE u.email = ? ORDER BY m.createdAt LIMIT 1",
  )
    .bind(`task${people}@example.com`)
    .first<{ userId: string; orgId: string }>();
  return { token, ...row! };
}
const setRole = (userId: string, orgId: string, role: string) =>
  env.AUTH_DB.prepare("UPDATE member SET role = ? WHERE userId = ? AND organizationId = ?").bind(role, userId, orgId).run();
const removeMember = (userId: string, orgId: string) => env.AUTH_DB.prepare("DELETE FROM member WHERE userId = ? AND organizationId = ?").bind(userId, orgId).run();

// One MCP request. `tasks` = the client declares the Tasks extension.
async function rpc(token: string, method: string, params: Record<string, unknown>, opts: { tasks?: boolean; name?: string; status?: number } = {}) {
  const res = await fetchWorker(
    "https://example.com/mcp",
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
            "io.modelcontextprotocol/clientInfo": { name: "step-15-tasks-test", version: "1.0.0" },
            "io.modelcontextprotocol/clientCapabilities": opts.tasks === false ? {} : { extensions: { [TASKS_EXTENSION]: {} } },
          },
        },
      }),
    },
    REAL_RUNS,
  );
  expect(res.status).toBe(opts.status ?? 200);
  // `any` on purpose: each test reads the exact shape it expects.
  return (await res.json()) as { result?: any; error?: { code: number; message: string } };
}
const generate = (token: string, args: Record<string, unknown> = {}, tasks = true) =>
  rpc(token, "tools/call", { name: "generate_sales_report", arguments: args }, { tasks, name: "generate_sales_report" });
const task = (token: string, method: "tasks/get" | "tasks/update" | "tasks/cancel", taskId: string, extra: Record<string, unknown> = {}) =>
  rpc(token, method, { taskId, ...extra }, { name: taskId });
const accept = (key: string, content: Record<string, unknown>) => ({ inputResponses: { [key]: { action: "accept", content } } });

beforeAll(() => {
  reportWorkflowDeps.makeDatabases = () => fakeDatabases;
});
afterAll(async () => {
  const { viaHyperdrive } = await import("../src/databases");
  reportWorkflowDeps.makeDatabases = viaHyperdrive;
});
beforeEach(() => {
  fake.reset();
  table.reset();
  fake.respond = table.answer;
});

describe("the Tasks extension is offered, and only used when the client asks for it", () => {
  it("advertises io.modelcontextprotocol/tasks in server/discover", async () => {
    const me = await newAdmin();
    const { result } = await rpc(me.token, "server/discover", {});
    expect(result.capabilities.extensions).toHaveProperty([TASKS_EXTENSION]);
  });

  it("refuses tasks/get, tasks/update and tasks/cancel from a client that did not declare Tasks (-32021)", async () => {
    const me = await newAdmin();
    for (const method of ["tasks/get", "tasks/update", "tasks/cancel"]) {
      const taskId = crypto.randomUUID();
      // Mcp-Name must carry the task id (the SDK rejects a mismatch first).
      const { error } = await rpc(me.token, method, { taskId }, { tasks: false, name: taskId, status: 400 });
      expect(error).toMatchObject({ code: -32021 });
    }
  });

  it("a client WITHOUT Tasks gets the plain answer (report_id) and the step 13 fallback flow", async () => {
    await using engine = await introspectWorkflow(introspectable);
    const me = await newAdmin();
    const { result } = await generate(me.token, {}, false);
    expect(result.resultType).toBe("complete");
    expect(result.structuredContent).toMatchObject({ months: 12, already_started: false });
    expect(result.content[0].text).toContain("get_report_status");
    expect(await engine.get()).toHaveLength(1);
  });

  it("a client WITH Tasks gets a task handle at once: the task id is the report id and the Workflow run id", async () => {
    await using engine = await introspectWorkflow(introspectable);
    const me = await newAdmin();
    const { result } = await generate(me.token);
    expect(result).toMatchObject({ resultType: "task", status: "working", ttlMs: null, pollIntervalMs: POLL_INTERVAL_MS });
    const id = result.taskId as string;
    // Durably created before the answer: the row exists, and so does the run.
    expect(at(me.orgId, id)).toMatchObject({ requested_by: me.userId, months: 12 });
    const [run] = await engine.get();
    expect(run).toBeDefined();
    // The same period again returns the SAME task, not a second run.
    expect((await generate(me.token)).result.taskId).toBe(id);
    expect(await engine.get()).toHaveLength(1);
  });
});

describe("the task lifecycle: working, input_required, completed", () => {
  it("shows progress, asks an admin to approve with a form, and completes with the report after tasks/update", async () => {
    await using engine = await introspectWorkflow(introspectable);
    const me = await newAdmin();
    const id = (await generate(me.token, { from_month: "2026-01", months: 12 })).result.taskId as string;
    const [run] = await engine.get();
    await run!.waitForStepResult({ name: "save report" });
    expect(table.pageReads).toBe(4);

    const waiting = (await task(me.token, "tasks/get", id)).result;
    expect(waiting).toMatchObject({ resultType: "complete", taskId: id, status: "input_required" });
    const form = waiting.inputRequests[INPUT_KEY.approve];
    expect(form.method).toBe("elicitation/create");
    expect(form.params.message).toContain("Publish it");
    expect(form.params.message).toContain("4,000 PKR"); // the summary is in the question
    expect(form.params.requestedSchema.properties.publish.type).toBe("boolean");

    expect((await task(me.token, "tasks/update", id, accept(INPUT_KEY.approve, { publish: true }))).result).toMatchObject({ resultType: "complete" });
    await run!.waitForStatus("complete");
    const done = (await task(me.token, "tasks/get", id)).result;
    expect(done).toMatchObject({ taskId: id, status: "completed" });
    expect(done.result.structuredContent).toMatchObject({ report_id: id, status: "published", report: { total_revenue: 4000, month_count: 12 } });
    expect(done.result.content[0].text).toContain("published");
  });

  it("reports real progress from the Workflow's steps: the percentage and the months being read", async () => {
    await using engine = await introspectWorkflow(introspectable);
    // Page 3 fails once, so the run pauses on its retry wait and the test can
    // read the progress in the middle of the run.
    await engine.modifyAll(async (m) => {
      await m.mockStepError({ name: "read page 3" }, new Error("slow database"), 1);
    });
    const me = await newAdmin();
    const id = (await generate(me.token, { from_month: "2026-01", months: 12 })).result.taskId as string;
    const [run] = await engine.get();
    await run!.waitForStepResult({ name: "read page 2" });
    // The progress notes the steps wrote (the last one before the page it reads).
    const row = at(me.orgId, id)!;
    expect(Number(row.progress)).toBeGreaterThan(0);
    expect(String(row.current_step)).toMatch(/^reading 2026-\d\d to 2026-\d\d \(page \d of 4\)$/);
    await run!.waitForStepResult({ name: "save report" });
    expect(at(me.orgId, id)).toMatchObject({ progress: 100 });
  });
});

describe("a report longer than a year waits for the starter's yes (input_required + tasks/update)", () => {
  it("asks with a form, goes on after yes, and reads all 18 months in 6 pages", async () => {
    await using engine = await introspectWorkflow(introspectable);
    const me = await newAdmin();
    const id = (await generate(me.token, { from_month: "2025-07", months: 18 })).result.taskId as string;
    const [run] = await engine.get();
    await run!.waitForStepResult({ name: "ask for size confirmation" });
    expect(table.pageReads).toBe(0); // nothing is read before the yes

    const asked = (await task(me.token, "tasks/get", id)).result;
    expect(asked.status).toBe("input_required");
    const form = asked.inputRequests[INPUT_KEY.confirmSize];
    expect(form.params.message).toContain("18 months (2025-07 to 2026-12 (18 months))");
    expect(form.params.requestedSchema.properties.run.type).toBe("boolean");

    await task(me.token, "tasks/update", id, accept(INPUT_KEY.confirmSize, { run: true }));
    expect(await run!.waitForStepResult({ name: "save report" })).toBe("saved");
    expect(table.pageReads).toBe(6);
    expect((at(me.orgId, id)!.report as { months: unknown[] }).months).toHaveLength(18);
  });

  it("a 'no' (decline) cancels the task, and nothing is read", async () => {
    await using engine = await introspectWorkflow(introspectable);
    const me = await newAdmin();
    const id = (await generate(me.token, { from_month: "2025-07", months: 18 })).result.taskId as string;
    const [run] = await engine.get();
    await run!.waitForStepResult({ name: "ask for size confirmation" });
    await task(me.token, "tasks/update", id, { inputResponses: { [INPUT_KEY.confirmSize]: { action: "decline" } } });
    await run!.waitForStatus("complete");
    expect(await run!.getOutput()).toEqual({ status: "cancelled", reason: REASONS.declined });
    expect((await task(me.token, "tasks/get", id)).result).toMatchObject({ status: "cancelled", statusMessage: REASONS.declined });
    expect(table.pageReads).toBe(0);
  });

  it("an answer for a key it is not waiting for, or a closed form, changes nothing", async () => {
    await using engine = await introspectWorkflow(introspectable);
    const me = await newAdmin();
    const id = (await generate(me.token, { from_month: "2025-07", months: 18 })).result.taskId as string;
    const [run] = await engine.get();
    await run!.waitForStepResult({ name: "ask for size confirmation" });
    await task(me.token, "tasks/update", id, accept(INPUT_KEY.approve, { publish: true })); // wrong question
    await task(me.token, "tasks/update", id, { inputResponses: { [INPUT_KEY.confirmSize]: { action: "cancel" } } }); // form closed
    await task(me.token, "tasks/update", id, { inputResponses: { made_up: { action: "accept", content: {} } } });
    expect(at(me.orgId, id)).toMatchObject({ status: "awaiting_confirmation" });
    expect((await task(me.token, "tasks/get", id)).result.status).toBe("input_required");
  });
});

describe("authority at run time: the starter is removed while the task waits in input_required", () => {
  it("is cancelled (not continued) when the hour's check finds the starter gone", async () => {
    await using engine = await introspectWorkflow(introspectable);
    // The one-hour answer window, shortened to one second for this test only:
    // the run REALLY waits, nobody answers, and then the real check runs.
    reportWorkflowDeps.confirmWindow = "1 second";
    onTestFinished(() => void (reportWorkflowDeps.confirmWindow = CONFIRM_WINDOW));
    const me = await newAdmin();
    const id = (await generate(me.token, { from_month: "2025-07", months: 18 })).result.taskId as string;
    const [run] = await engine.get();
    // It has asked and is now WAITING for the answer (input_required)...
    await run!.waitForStepResult({ name: "ask for size confirmation" });
    expect((await task(me.token, "tasks/get", id)).result.status).toBe("input_required");
    // ...when the starter is removed from the company.
    await removeMember(me.userId, me.orgId);
    await run!.waitForStatus("complete");
    expect(await run!.getOutput()).toEqual({ status: "cancelled", reason: REASONS.starterRemoved });
    expect(at(me.orgId, id)).toMatchObject({ status: "cancelled", stop_reason: REASONS.starterRemoved, report: null });
    expect(table.pageReads).toBe(0);
    // And they can no longer reach the server at all (no token is enough without membership).
    const res = await fetchWorker("https://example.com/mcp", { method: "POST", headers: { authorization: `Bearer ${me.token}`, "content-type": "application/json" }, body: "{}" });
    expect(res.status).toBe(401);
  });

  it("is cancelled when a 'yes' arrives after the starter was removed (checked when the answer arrives)", async () => {
    await using engine = await introspectWorkflow(introspectable);
    const me = await newAdmin();
    const id = (await generate(me.token, { from_month: "2025-07", months: 18 })).result.taskId as string;
    const [run] = await engine.get();
    await run!.waitForStepResult({ name: "ask for size confirmation" });
    // The yes was sent a moment before the removal reached the database (the
    // race the re-check is for): send it straight to the run, then remove.
    await removeMember(me.userId, me.orgId);
    await (await exports.SalesReportWorkflow.get(id)).sendEvent({ type: CONFIRM_EVENT, payload: { userId: me.userId, requestId: "late", accept: true } });
    await run!.waitForStatus("complete");
    expect(await run!.getOutput()).toEqual({ status: "cancelled", reason: REASONS.starterRemoved });
    expect(table.pageReads).toBe(0);
  });

  it("a forged answer naming someone else is not believed", async () => {
    await using engine = await introspectWorkflow(introspectable);
    const me = await newAdmin();
    const id = (await generate(me.token, { from_month: "2025-07", months: 18 })).result.taskId as string;
    const [run] = await engine.get();
    await run!.waitForStepResult({ name: "ask for size confirmation" });
    await (await exports.SalesReportWorkflow.get(id)).sendEvent({ type: CONFIRM_EVENT, payload: { userId: "someone-else", requestId: "x", accept: true } });
    await run!.waitForStatus("complete");
    expect(await run!.getOutput()).toEqual({ status: "cancelled", reason: REASONS.badConfirmation });
  });
});

describe("cancelling a task terminates its Workflow run", () => {
  it("tasks/cancel marks the task cancelled AND terminates the run, so nothing is published later", async () => {
    await using engine = await introspectWorkflow(introspectable);
    const me = await newAdmin();
    const id = (await generate(me.token, { from_month: "2026-01", months: 12 })).result.taskId as string;
    const [run] = await engine.get();
    await run!.waitForStepResult({ name: "save report" });

    expect((await task(me.token, "tasks/cancel", id)).result).toMatchObject({ resultType: "complete" });
    await run!.waitForStatus("terminated");
    expect(at(me.orgId, id)).toMatchObject({ status: "cancelled", stop_reason: REASONS.cancelledByUser("starter"), published_at: null });
    expect((await task(me.token, "tasks/get", id)).result).toMatchObject({ status: "cancelled" });
    // Cancelling again, or approving now, changes nothing.
    expect((await task(me.token, "tasks/cancel", id)).result).toMatchObject({ resultType: "complete" });
    await task(me.token, "tasks/update", id, accept(INPUT_KEY.approve, { publish: true }));
    expect(at(me.orgId, id)).toMatchObject({ status: "cancelled" });
  });

  it("the cancel_report tool (for clients without Tasks) does the same", async () => {
    await using engine = await introspectWorkflow(introspectable);
    const me = await newAdmin();
    const id = (await generate(me.token, { from_month: "2025-07", months: 18 }, false)).result.structuredContent.report_id as string;
    const [run] = await engine.get();
    await run!.waitForStepResult({ name: "ask for size confirmation" });
    // Step 16: the first call only asks; the person says yes with the token and the word.
    const asked = (await rpc(me.token, "tools/call", { name: "cancel_report", arguments: { report_id: id } }, { tasks: false, name: "cancel_report" })).result;
    expect(asked.structuredContent).toMatchObject({ status: "needs_confirmation", type_this: "CANCEL" });
    expect(at(me.orgId, id)).not.toMatchObject({ status: "cancelled" });
    const { result } = await rpc(
      me.token,
      "tools/call",
      { name: "cancel_report", arguments: { report_id: id, confirmation_token: asked.structuredContent.confirmation_token, confirm_text: "CANCEL" } },
      { tasks: false, name: "cancel_report" },
    );
    expect(result.structuredContent).toEqual({ report_id: id, outcome: "cancelled" });
    await run!.waitForStatus("terminated");
    expect(at(me.orgId, id)).toMatchObject({ status: "cancelled" });
  });

  it("an admin who denies the approval form cancels it: nothing is published", async () => {
    await using engine = await introspectWorkflow(introspectable);
    const me = await newAdmin();
    const id = (await generate(me.token, { from_month: "2026-01", months: 12 })).result.taskId as string;
    const [run] = await engine.get();
    await run!.waitForStepResult({ name: "save report" });
    await task(me.token, "tasks/update", id, accept(INPUT_KEY.approve, { publish: false }));
    await run!.waitForStatus("terminated");
    expect(at(me.orgId, id)).toMatchObject({ status: "cancelled", stop_reason: REASONS.notApproved, published_at: null });
  });
});

describe("tenant isolation and ownership", () => {
  it("another company's task id is refused by tasks/get, tasks/update and tasks/cancel, exactly like a made-up id, and the run is untouched", async () => {
    await using engine = await introspectWorkflow(introspectable);
    const a = await newAdmin();
    const b = await newAdmin();
    expect(a.orgId).not.toBe(b.orgId);
    const id = (await generate(a.token)).result.taskId as string;
    const [run] = await engine.get();
    await run!.waitForStepResult({ name: "save report" });

    const madeUp = await task(b.token, "tasks/get", crypto.randomUUID());
    expect(madeUp.error?.message).toContain("Unknown task");
    fake.events = [];
    for (const method of ["tasks/get", "tasks/update", "tasks/cancel"] as const) {
      const answer = await task(b.token, method, id, method === "tasks/update" ? accept(INPUT_KEY.approve, { publish: true }) : {});
      expect(answer.result, method).toBeUndefined();
      expect(answer.error, method).toEqual(madeUp.error);
    }
    // A is untouched: still waiting for approval (the run is checked below).
    expect(at(a.orgId, id)).toMatchObject({ status: "awaiting_approval" });
    // B's lookups ran as B's OWN company and only read.
    const asB = fake.calls.filter((c) => c.params[0] === b.orgId && c.text.includes("sales_reports"));
    expect(asB.length).toBeGreaterThan(0);
    for (const call of asB) expect(call.text).toMatch(/^\s*SELECT/);
    // A can still approve: the run was really left alone.
    await task(a.token, "tasks/update", id, accept(INPUT_KEY.approve, { publish: true }));
    await run!.waitForStatus("complete");
    expect(at(a.orgId, id)).toMatchObject({ status: "published" });
  });

  it("in the same company, a member who did not start it can neither see nor cancel the task; an admin can", async () => {
    const me = await newAdmin();
    const theirs = "33333333-3333-4333-8333-333333333333";
    table.rows.push(reportRow({ org_id: me.orgId, report_id: theirs, year: 2026, requested_by: "a-colleague", status: "running", current_step: "reading page 1 of 4" }));

    await setRole(me.userId, me.orgId, "member");
    const madeUp = await task(me.token, "tasks/get", crypto.randomUUID());
    for (const method of ["tasks/get", "tasks/cancel"] as const) expect((await task(me.token, method, theirs)).error, method).toEqual(madeUp.error);
    expect(at(me.orgId, theirs)).toMatchObject({ status: "running" });

    await setRole(me.userId, me.orgId, "admin");
    expect((await task(me.token, "tasks/get", theirs)).result).toMatchObject({ taskId: theirs, status: "working" });
    await task(me.token, "tasks/cancel", theirs);
    expect(at(me.orgId, theirs)).toMatchObject({ status: "cancelled", stop_reason: REASONS.cancelledByUser("admin") });
  });

  it("only the starter can answer the size question, even an admin of the same company cannot answer for them", async () => {
    const me = await newAdmin();
    const theirs = "44444444-4444-4444-8444-444444444444";
    table.rows.push(reportRow({ org_id: me.orgId, report_id: theirs, year: 2025, from_month: "2025-07", months: 18, requested_by: "a-colleague", status: "awaiting_confirmation", current_step: "waiting" }));
    // The admin sees it waiting, but without a form they could not use.
    expect((await task(me.token, "tasks/get", theirs)).result).toMatchObject({ status: "working", statusMessage: "Waiting for the person who started it to confirm the size." });
    await task(me.token, "tasks/update", theirs, accept(INPUT_KEY.confirmSize, { run: true }));
    expect(at(me.orgId, theirs)).toMatchObject({ status: "awaiting_confirmation" });
    const { result } = await rpc(me.token, "tools/call", { name: "confirm_report_size", arguments: { report_id: theirs, run: true } }, { tasks: false, name: "confirm_report_size" });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("Only the person who started this report");
  });
});
