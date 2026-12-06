import { describeDbError, ToolProblem, type Db, type Query } from "./db";
import type { TenantContext } from "./tenant";

// How every tool and resource runs: one log line per call, errors turned into
// messages that say what to do next without leaking anything.

// A tool error the model can act on: it says what failed and what to do next.
export const toolError = (text: string) => ({ isError: true as const, content: [{ type: "text" as const, text }] });

export function toolHelpers(db: Db, who: TenantContext) {
  // Lesson 19.10, gap 6: the log holds the company, tool, outcome and time,
  // never rows, SQL, emails or the database's own error text (which can quote
  // values). `db` shows which database the company's queries went to.
  const logger = (name: string) => {
    const started = Date.now();
    return (outcome: string) =>
      console.log(JSON.stringify({ tenant: `org:${who.orgId}`, requestId: who.requestId, db: who.tier, tool: name, outcome, ms: Date.now() - started }));
  };

  // Runs a tool's work. A ToolProblem is shown as it is; anything else becomes
  // `unavailable`, or the database wording when none was given.
  async function guarded<T>(name: string, unavailable: string | null, run: () => Promise<T>) {
    const log = logger(name);
    try {
      const result = await run();
      log("ok");
      return result;
    } catch (error) {
      if (error instanceof ToolProblem) {
        log("refused");
        return toolError(error.message);
      }
      const kind = describeDbError(error);
      log(`db_${kind}`);
      if (unavailable) return toolError(unavailable);
      return toolError(
        kind === "timeout"
          ? "The sales database did not answer in time. It may be waking up. Try again in a few seconds."
          : "The sales database could not answer right now. Please try again in a minute; if it keeps failing, tell the user the data service is unavailable.",
      );
    }
  }

  // Every database tool runs here: inside ONE forTenant transaction for the
  // caller's company (from the verified token).
  const asCompany = <T>(name: string, work: (query: Query) => Promise<T>) => guarded(name, null, () => db.forTenant(who.orgId, work));

  return { logger, guarded, asCompany, toolError };
}

export type ToolHelpers = ReturnType<typeof toolHelpers>;
