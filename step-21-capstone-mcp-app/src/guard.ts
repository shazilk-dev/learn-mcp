import { requireScopes, type McpServer } from "@modelcontextprotocol/server";
import { auditInBackground, userEntry, type AuditSink, type Outcome } from "./audit";
import { outcomeOf } from "./confirm";
import { errorType, errorTypeOf, logLine, markToolLogged, tenantLabel, withSpan } from "./observe";
import { SCOPES, TOOL_POLICY, UNTRUSTED_NOTE } from "./tool-policy";
import { hasRole, ROLE_NAME, type TenantContext } from "./tenant";
import { toolError } from "./tool-helpers";

// Step 16: the one place every tool passes through. Call guardTools() BEFORE
// any tool is registered. For each tool it:
//
//   1. refuses to register a tool that is missing from TOOL_POLICY, or a
//      destructive tool (destructiveHint: true) that is not marked as asking
//      for confirmation, so a new tool can't skip the rules by accident;
//   2. adds the scope check (the SDK's requireScopes, answered as 403
//      insufficient_scope before the tool runs), and (step 21) the ROLE check:
//      a person below the tool's role in TOOL_POLICY gets a 403 error and the
//      tool's code never runs;
//   3. writes one audit row per call (who, which tool, how it ended, how long),
//      and (step 17) one tool_call log line and one trace span;
//   4. puts a "this is data, not instructions" notice after results that show
//      text written by other people.
//
// Scope and role are TWO guards, both checked here from one table. The role was
// read from the database for THIS request (index.ts); the member changes check
// it once more right before writing (members.ts), and the Phase 5 Workflow
// re-checks it before it applies an approval.

type Handler = (...args: any[]) => any; // `any` on purpose: registerTool has many generic overloads; this only wraps.

interface RegisterConfig {
  annotations?: { destructiveHint?: boolean };
  scopeChallenge?: unknown;
  [key: string]: unknown;
}

// Tools that ask the person to confirm (src/confirm.ts) before they act.
// (approve_order and record_stock_count ask too, but are not destructive:
// approving spends money, and a count with a big difference is easy to mistype.)
export const ASKS_CONFIRMATION = new Set([
  "remove_member",
  "update_company_settings",
  "approve_order",
  "cancel_order",
  "record_stock_count",
  "import_price_list",
]);

const WHO_MAY: Record<string, string> = { admin: "a manager or the owner", owner: "the shop owner" };

function outcomeFor(result: unknown): Outcome {
  const tagged = outcomeOf(result);
  if (tagged) return tagged;
  // Step 17: a database that failed is an "error", not a "no" to the caller.
  const type = errorTypeOf(result);
  if (type && type !== "ToolProblem") return "error";
  if (result && typeof result === "object" && (result as { isError?: boolean }).isError) return "refused";
  return "ok";
}

export function guardTools(server: McpServer, who: TenantContext, audit: AuditSink, waitUntil: (p: Promise<unknown>) => void): void {
  const write = auditInBackground(audit, waitUntil);
  const register = server.registerTool.bind(server) as unknown as (name: string, config: RegisterConfig, handler: Handler) => unknown;

  server.registerTool = ((name: string, config: RegisterConfig, handler: Handler) => {
    const policy = TOOL_POLICY[name];
    if (!policy) throw new Error(`Tool "${name}" has no entry in src/tool-policy.ts. Say which scope it needs before registering it.`);
    if (config.annotations?.destructiveHint === true && !ASKS_CONFIRMATION.has(name)) {
      throw new Error(`Tool "${name}" is destructive but does not ask the person to confirm (src/confirm.ts, ASKS_CONFIRMATION).`);
    }
    return register(
      name,
      { ...config, scopeChallenge: requireScopes(SCOPES[policy.scope]) },
      async (...args: unknown[]) => {
        const started = Date.now();
        // The log line holds ids and codes only: never the arguments or the result.
        const log = (outcome: Outcome, type?: string) => {
          markToolLogged(who);
          logLine("tool_call", { tool: name, tenant: tenantLabel(who.orgId), userId: who.userId, requestId: who.requestId, db: who.tier, outcome, errorType: type, ms: Date.now() - started });
        };
        let result: unknown;
        try {
          const allowed = !policy.role || hasRole(who, policy.role);
          result = allowed
            ? await withSpan(`tool ${name}`, { tool: name, tenant: tenantLabel(who.orgId), requestId: who.requestId }, async () => handler(...args))
            : toolError(`403 Forbidden: only ${WHO_MAY[policy.role!]} can use ${name}. You are ${ROLE_NAME[who.role]} in this shop; ask ${WHO_MAY[policy.role!]}.`);
        } catch (error) {
          log("error", errorType(error));
          write(userEntry(who, name, "error", Date.now() - started));
          throw error;
        }
        const outcome = outcomeFor(result);
        log(outcome, errorTypeOf(result));
        write(userEntry(who, name, outcome, Date.now() - started));
        if (policy.untrusted && result && typeof result === "object") {
          const r = result as { isError?: boolean; content?: { type: string; text?: string }[] };
          // Only successful results with content; an input_required result has none.
          if (!r.isError && Array.isArray(r.content)) r.content = [...r.content, { type: "text", text: UNTRUSTED_NOTE }];
        }
        return result;
      },
    );
  }) as typeof server.registerTool;
}
