import { describeDbError, ruleProblem, ToolProblem, type Db, type Query } from "./db";
import type { TenantContext } from "./tenant";
import { logLine, tagErrorType, tenantLabel } from "./observe";

// How every tool and resource runs: errors turned into messages that say what
// to do next without leaking anything. The log line for a tool call is written
// in one place (guard.ts); `logger` is for resources, skills, tasks and events,
// and for extra detail inside a tool.

// A tool error the model can act on: it says what failed and what to do next.
export const toolError = (text: string) => ({ isError: true as const, content: [{ type: "text" as const, text }] });

export function toolHelpers(db: Db, who: TenantContext) {
  // Lesson 19.10, gap 6: the log holds the company, tool, outcome and time,
  // never rows, SQL, emails or the database's own error text (which can quote
  // values). `db` shows which database the company's queries went to.
  const logger = (name: string) => {
    const started = Date.now();
    return (outcome: string) =>
      logLine("operation", { tenant: tenantLabel(who.orgId), userId: who.userId, requestId: who.requestId, db: who.tier, name, outcome, ms: Date.now() - started });
  };

  // Runs a tool's work. A ToolProblem is shown as it is; anything else becomes
  // `unavailable`, or the database wording when none was given.
  async function guarded<T>(_name: string, unavailable: string | null, run: () => Promise<T>) {
    try {
      return await run();
    } catch (error) {
      if (error instanceof ToolProblem) return tagErrorType(toolError(error.message), "ToolProblem");
      const rule = ruleProblem(error);
      if (rule) return tagErrorType(toolError(rule.message), "ToolProblem");
      const kind = describeDbError(error);
      const message =
        unavailable ??
        (kind === "timeout"
          ? "The inventory database did not answer in time. It may be waking up. Try again in a few seconds."
          : "The inventory database could not answer right now. Please try again in a minute; if it keeps failing, tell the user the data service is unavailable.");
      return tagErrorType(toolError(message), `db_${kind}`);
    }
  }

  // Every database tool runs here: inside ONE forTenant transaction for the
  // caller's company (from the verified token).
  const asCompany = <T>(name: string, work: (query: Query) => Promise<T>) => guarded(name, null, () => db.forTenant(who.orgId, work));

  return { logger, guarded, asCompany, toolError };
}

export type ToolHelpers = ReturnType<typeof toolHelpers>;
