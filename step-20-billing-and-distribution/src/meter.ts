import type { McpServer, ServerContext } from "@modelcontextprotocol/server";
import type { Billing } from "./billing";
import { tagOutcome, type Confirmations } from "./confirm";
import { METER_LABEL, UNMETERED_TOOLS, isLargeShare, type Meter } from "./plans";
import { toolError, type ToolHelpers } from "./tool-helpers";

// Step 20: EVERY tool call is checked against the company's plan and counted,
// before the tool does anything. As with the rate limit (step 11) this wraps
// registerTool once, so a new tool can't forget it. Call it after guardTools and
// before limitWrites: the audit log then also records "over_limit".

const NOT_CHECKED = "Nothing was done: your company's plan could not be checked right now. Please try again in a moment.";

export const overLimit = async (billing: Billing, meter: Meter, used: number) =>
  tagOutcome(toolError(await billing.refusal(meter, used)), "over_limit");

export function meterTools(server: McpServer, billing: Billing, logger: ToolHelpers["logger"]): void {
  // `any` on purpose: registerTool has several generic overloads; this only wraps.
  const register = server.registerTool.bind(server) as (name: string, config: any, handler: (...args: any[]) => any) => any;
  server.registerTool = ((name: string, config: any, handler: (...args: any[]) => any) => {
    if (UNMETERED_TOOLS.has(name)) return register(name, config, handler);
    return register(name, config, async (...args: any[]) => {
      const log = logger(name);
      try {
        const taken = await billing.take("calls", 1);
        if (!taken.allowed) {
          log("over_limit");
          return await overLimit(billing, "calls", taken.used);
        }
      } catch {
        log("plan_unavailable");
        return toolError(NOT_CHECKED); // fail closed: no check, no work
      }
      return handler(...args);
    });
  }) as typeof server.registerTool;
}

export interface PaidWork {
  tool: string;
  args: Record<string, unknown>;
  meter: Meter;
  amount: number;
  // What will happen, for the person who confirms.
  summary: string;
  // The word they type.
  word: string;
}

// Before work that is part of a paid limit (a report, an import): is it in the
// plan, is there enough left, and, when it takes a large share of the month,
// does the PERSON agree? It counts nothing; the caller takes the amount when the
// work really starts. Returns undefined to go ahead, or the result to send back.
export async function checkPaidWork(billing: Billing, confirm: Confirmations, ctx: ServerContext, work: PaidWork) {
  const limit = (await billing.state()).limits[work.meter];
  const used = (await billing.usage())[work.meter];
  if (used + work.amount > limit) return overLimit(billing, work.meter, used);
  if (!isLargeShare(work.amount, limit)) return undefined;
  const gate = await confirm.gate(ctx, work.tool, work.args, {
    summary: `${work.summary} This uses ${work.amount} of your company's ${limit} ${METER_LABEL[work.meter]} for this month (${limit - used} left).`,
    word: work.word,
    note: "Once the work starts it counts against the limit.",
  });
  return gate.proceed ? undefined : gate.result;
}
