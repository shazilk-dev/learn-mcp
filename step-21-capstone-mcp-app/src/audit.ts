import type { Db, Query } from "./db";
import type { TenantContext } from "./tenant";
import { logLine, tenantLabel } from "./observe";

// Step 16: the audit log. One row per tool call (and per consequential step of
// background work), in Neon table audit_log (migration 0019): who, what, when
// and how it ended. Book lesson 18.16.
//
// What a row holds, and why only that:
//   org_id, actor (user id or service name), action (tool name), outcome
//   (a short code from OUTCOMES below), request id, duration.
// Never the arguments, the result, a token, an email or a customer name: an
// audit log is read by many people for a long time, so it must not become a
// second copy of the company's personal data (lesson 19.10, gap 6).

export const OUTCOMES = [
  "ok", // the tool did its work
  "refused", // a clear "no": validation, wrong role, not found, limit reached
  "error", // something failed (database down, timeout)
  "confirmation_requested", // a destructive tool asked the person to confirm (nothing changed yet)
  "confirmation_declined", // the person said no, or typed the wrong word
  "confirmation_invalid", // a confirmation came back changed, expired or from someone else
  "rate_limited",
  "over_limit", // the company's plan does not allow it: a monthly limit, or a paid feature
  "stopped_no_authority", // background work stopped: the person was removed or demoted
] as const;
export type Outcome = (typeof OUTCOMES)[number];

export interface AuditEntry {
  orgId: string;
  actorKind: "user" | "service";
  actor: string;
  action: string;
  outcome: Outcome;
  requestId: string;
  ms: number;
}

// Where entries go. Production: Neon (below). The Worker tests plug in a
// recording sink, so they can check exactly what was written.
export type AuditSink = (entry: AuditEntry) => Promise<void>;

// A named identity for work with no person behind it (AGENTS.md, "Authority at
// run time"; book lesson 20.14). It is never a user id, so the audit log shows
// at a glance that no person did it.
// Phase 5 uses it for the delivery reminders the purchase-order Workflow sends.
export const SERVICE = {
  deliveryReminder: "service:delivery-reminder",
} as const;

export const INSERT_AUDIT_SQL = "INSERT INTO audit_log (org_id, actor_kind, actor, action, outcome, request_id, ms) VALUES ($1, $2, $3, $4, $5, $6, $7)";

// Inside a transaction that is already open for this company (a Workflow step
// that stops a report, say): the row commits or rolls back with the rest.
export const writeAudit = (query: Query, e: AuditEntry) =>
  query(INSERT_AUDIT_SQL, [e.orgId, e.actorKind, e.actor.slice(0, 64), e.action, e.outcome, e.requestId.slice(0, 64), Math.max(0, Math.round(e.ms))]);

export function neonAudit(db: Db): AuditSink {
  return async (e) => {
    await db.forTenant(e.orgId, (query) => writeAudit(query, e));
  };
}

// Background work (queue messages, deliveries) has no request to hand the row
// to, so it writes its own, and never lets a failure here change what the job
// did: the structured log line is the fallback.
export async function auditJob(db: Db, e: AuditEntry): Promise<void> {
  try {
    await neonAudit(db)(e);
  } catch {
    logLine("problem", { problem: "audit_write_failed", tenant: tenantLabel(e.orgId), requestId: e.requestId, action: e.action, outcome: e.outcome });
  }
}

// Writing the audit row must never break or slow the tool call itself: it is
// handed to waitUntil (the Worker finishes it after the answer is sent), and a
// failure is logged as a structured line instead (Workers Logs keep it).
export function auditInBackground(sink: AuditSink, waitUntil: (p: Promise<unknown>) => void): AuditSink {
  return async (entry) => {
    waitUntil(
      sink(entry).catch(() =>
        logLine("problem", { problem: "audit_write_failed", tenant: tenantLabel(entry.orgId), requestId: entry.requestId, action: entry.action, outcome: entry.outcome }),
      ),
    );
  };
}

// The user entry for a tool call by the person in `who`.
export const userEntry = (who: TenantContext, action: string, outcome: Outcome, ms: number): AuditEntry => ({
  orgId: who.orgId,
  actorKind: "user",
  actor: who.userId,
  action,
  outcome,
  requestId: who.requestId,
  ms,
});
