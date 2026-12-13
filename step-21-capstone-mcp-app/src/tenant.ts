// WHO is calling, and for WHICH company. Built once per request from the
// verified token plus fresh database lookups (see resolveTenant), then handed
// to every tool and resource. They never accept a company or user id as an
// argument, because a model (or an attacker writing text the model reads) could
// put someone else's id there.

export type Role = "member" | "admin";
// Stockroom Inventory keeps every company in shared tables with row-level
// security (no dedicated databases: see PLAN.md 2.2).
export type Tier = "shared";

export interface TenantContext {
  orgId: string;
  userId: string;
  role: Role;
  tier: Tier;
  requestId: string; // to follow one request through logs and later background work
}

// A company can have several roles in one text, e.g. "admin,member".
export const toRole = (stored: string): Role => (stored.split(",").includes("admin") ? "admin" : "member");

// The membership as it is in the database RIGHT NOW. null = not a member (any
// more). Reading it on every request means a removal or a demotion takes effect
// on the very next call, even while the person's token is still valid.
export async function currentRole(authDb: D1Database, userId: string, orgId: string): Promise<Role | null> {
  if (!userId || !orgId) return null;
  const row = await authDb
    .prepare("SELECT role FROM member WHERE userId = ? AND organizationId = ?")
    .bind(userId, orgId)
    .first<{ role: string }>();
  return row ? toRole(row.role) : null;
}

// The company and user come ONLY from the verified token's claims. Anything the
// request body says about companies is never looked at.
export function claimsOf(claims: { sub?: unknown; org_id?: unknown }): { userId: string; orgId: string } | null {
  const userId = typeof claims.sub === "string" ? claims.sub : "";
  const orgId = typeof claims.org_id === "string" ? claims.org_id : "";
  return userId && orgId ? { userId, orgId } : null;
}

// The OAuth scopes this token was granted (the `scope` claim is one text, with
// spaces between the scopes). Anything that isn't text counts as no scopes.
export function scopesOf(claims: { scope?: unknown }): string[] {
  return typeof claims.scope === "string" ? claims.scope.split(" ").filter(Boolean) : [];
}

// ---- Tenant-scoped names -----------------------------------------------------
//
// Every name the server stores or sends starts with the company, so two
// companies can never share an entry.

// Phase 5 adds the name of a purchase-order Workflow run here (built from the
// verified company, never from tool input).

// What every Workflow run must carry (step 13). The handler re-checks the
// membership before it does anything: the person may have been removed since
// the work was started. The ROLE is left out
// on purpose, so no handler can trust a role that is out of date.
export interface TenantEnvelope {
  orgId: string;
  userId: string;
  requestId: string;
}

export const tenantEnvelope = (ctx: TenantContext): TenantEnvelope => ({
  orgId: ctx.orgId,
  userId: ctx.userId,
  requestId: ctx.requestId,
});
