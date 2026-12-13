import { MissingRequiredClientCapabilityError, ProtocolError, ProtocolErrorCode, type McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { ToolProblem, type Db } from "./db";
import { REASONS } from "./report-rules";
import { answerSizeQuestion, cancelReport, findManagedReport, sendApproval, withLiveStatus, type ReportRuns } from "./report-actions";
import { rateLimitMessage } from "./rate-limit";
import type { SettingsStore } from "./settings";
import type { UserStateStub } from "./user-state";
import { INPUT_KEY, TASKS_EXTENSION, readAnswer, taskView, type TaskView } from "./task-rules";
import type { TenantContext } from "./tenant";
import type { ToolHelpers } from "./tool-helpers";

// ---------------------------------------------------------------------------
// Step 14: the MCP Tasks extension (io.modelcontextprotocol/tasks), served on
// top of the step 13 Workflow.
//
//   tools/call generate_sales_report  -> a task handle at once (resultType "task")
//   tasks/get    { taskId }           -> its state now, from the Neon row
//   tasks/update { taskId, inputResponses } -> the user's answer to a form
//   tasks/cancel { taskId }           -> cancelled in Neon, Workflow run terminated
//
// The SDK we use (2.4.0) has no ready-made Tasks server, but it lets a server
// add methods and declare an extension, which is all a server needs. The task
// id IS the Workflow run id and the report id: nothing about a task is kept in
// the Worker's memory, so any copy of the Worker can answer any call.
// ---------------------------------------------------------------------------

const taskIdParams = z.object({ taskId: z.string().min(1).max(100) }).passthrough();

// The same answer for "never existed", "another company's" and "someone else's
// task in my company": a guessed id tells the caller nothing.
const unknownTask = () => new ProtocolError(ProtocolErrorCode.InvalidParams, "Unknown task. Check the task id, or start a new report.");
// A database or Workflow problem, with what to do next (and nothing leaked).
const unavailable = () => new ProtocolError(ProtocolErrorCode.InternalError, "The report service could not answer right now. Try again in a few seconds.");

export interface TaskServices {
  reports: ReportRuns;
  settings: SettingsStore;
  // Step 11's per-user write limit: answering or cancelling a task CHANGES
  // something, so it counts like a write tool.
  userState: UserStateStub;
}

// Did THIS request's client say it understands tasks? (2026-07-28: each request
// carries its client's capabilities in _meta.) A task is never returned to a
// client that did not ask for them; it gets the plain answer instead.
export function clientSupportsTasks(ctx: { mcpReq: { envelope?: { "io.modelcontextprotocol/clientCapabilities"?: { extensions?: Record<string, unknown> } } } }): boolean {
  return Boolean(ctx.mcpReq.envelope?.["io.modelcontextprotocol/clientCapabilities"]?.extensions?.[TASKS_EXTENSION]);
}

// The extension says a client that did not declare Tasks must get error -32021
// on tasks/get, tasks/update and tasks/cancel, naming what it is missing.
type RequestContext = Parameters<typeof clientSupportsTasks>[0];
function requireTasksCapability(ctx: RequestContext): void {
  if (!clientSupportsTasks(ctx)) {
    throw new MissingRequiredClientCapabilityError({ requiredCapabilities: { extensions: { [TASKS_EXTENSION]: {} } } });
  }
}

export function registerTasks(server: McpServer, db: Db, who: TenantContext, services: TaskServices, helpers: ToolHelpers): void {
  // Advertised in server/discover, so a client knows it may ask for tasks.
  server.server.registerCapabilities({ extensions: { [TASKS_EXTENSION]: {} } });
  const caller = { userId: who.userId, isAdmin: who.role === "admin" };

  // One log line per call, like the tools; a ProtocolError is passed on as it
  // is, anything else becomes "unavailable" (the details stay in our log).
  const run = async <T>(method: string, work: () => Promise<T>): Promise<T> => {
    const log = helpers.logger(method);
    try {
      const result = await work();
      log("ok");
      return result;
    } catch (error) {
      // A rule said no (for example "only the starter can answer"): say so.
      if (error instanceof ToolProblem) {
        log("refused");
        throw new ProtocolError(ProtocolErrorCode.InvalidRequest, error.message);
      }
      if (error instanceof ProtocolError) {
        log(error.code === ProtocolErrorCode.InvalidParams ? "unknown_task" : "refused");
        throw error;
      }
      log("unavailable");
      throw unavailable();
    }
  };

  const load = async (taskId: string) => {
    const row = await findManagedReport(db, who, taskId);
    if (!row) throw unknownTask();
    return withLiveStatus(row, services.reports);
  };
  const viewOf = async (taskId: string): Promise<TaskView> => {
    const row = await load(taskId);
    const { currency } = await db.forTenant(who.orgId, (query) => services.settings.get(query));
    return taskView(row, caller, currency);
  };

  server.server.setRequestHandler("tasks/get", { params: taskIdParams }, (params, ctx) =>
    run("tasks/get", async () => {
      requireTasksCapability(ctx);
      return viewOf(params.taskId);
    }),
  );

  // The same rate limit as every write tool (step 11), checked before anything.
  const takeWriteSlot = async () => {
    const slot = await services.userState.takeWriteSlot();
    if (!slot.allowed) throw new ProtocolError(ProtocolErrorCode.InvalidRequest, rateLimitMessage(slot.retryAfterSeconds));
  };

  // The SDK lifts `inputResponses` OUT of the params before the handler sees
  // them (2026-07-28 multi-round-trip rule) and hands them over in
  // ctx.mcpReq.inputResponses. They come from the client, so readAnswer()
  // checks each one; nothing else is trusted.
  server.server.setRequestHandler("tasks/update", { params: taskIdParams }, (params, ctx) =>
    run("tasks/update", async () => {
      requireTasksCapability(ctx);
      await takeWriteSlot();
      const row = await load(params.taskId);
      const responses = ctx.mcpReq.inputResponses ?? {};
      // Each answer is used only when the task is really waiting for it and
      // the caller is allowed to give it. Anything else is ignored, as the
      // extension asks (an unknown or already-answered key changes nothing).
      if (row.status === "awaiting_confirmation" && row.requested_by === who.userId) {
        const answer = readAnswer(responses, INPUT_KEY.confirmSize, "run");
        if (answer !== "none") await answerSizeQuestion(who, services.reports, row, answer === "yes");
      }
      if (row.status === "awaiting_approval" && who.role === "admin") {
        const answer = readAnswer(responses, INPUT_KEY.approve, "publish");
        if (answer === "yes") await sendApproval(who, services.reports, row);
        if (answer === "no") await cancelReport(db, who, services.reports, row, REASONS.notApproved);
      }
      return {};
    }),
  );

  server.server.setRequestHandler("tasks/cancel", { params: taskIdParams }, (params, ctx) =>
    run("tasks/cancel", async () => {
      requireTasksCapability(ctx);
      await takeWriteSlot();
      const row = await load(params.taskId);
      // Cancelling a task that already ended is not an error: it simply stays as it ended.
      await cancelReport(db, who, services.reports, row);
      return {};
    }),
  );
}
