// WHO is calling, and for WHICH company. Built once per request from the
// verified token plus fresh database lookups (see resolveTenant), then handed
// to every tool and resource. They never accept a company or user id as an
// argument, because a model (or an attacker writing text the model reads) could
// put someone else's id there.

export type Role = "member" | "admin";
// shared: shared tables with row-level security. enterprise: its own database.
export type Tier = "shared" | "enterprise";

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
// companies can never share an entry. Later steps (Durable Objects, queues,
// Workflows, tasks, events) must use these.

// A part may not be empty or contain ":", the separator. Otherwise the parts
// ("a:b", "c") and ("a", "b:c") would make the same name.
function part(value: string): string {
  if (!value || value.includes(":")) throw new Error("A tenant name part must be non-empty and contain no ':'");
  return value;
}

// For KV keys: org:<orgId>:settings
export function tenantKey(ctx: Pick<TenantContext, "orgId">, ...parts: string[]): string {
  if (parts.length === 0) throw new Error("A tenant key needs at least one part after the company");
  return ["org", part(ctx.orgId), ...parts.map(part)].join(":");
}

// For Durable Object names (step 11): one object per user per company.
export function tenantObjectName(ctx: Pick<TenantContext, "orgId" | "userId">): string {
  return ["org", part(ctx.orgId), "user", part(ctx.userId)].join(":");
}

// For company-wide Durable Objects, one per company: event subscriptions (step 15)
// and the usage counter (step 20). `purpose` keeps their names apart.
export function tenantCompanyObjectName(ctx: Pick<TenantContext, "orgId">, purpose: "events" | "usage" = "events"): string {
  return ["org", part(ctx.orgId), purpose].join(":");
}

// What every queue message, Workflow run, task and event must carry (steps 12
// to 15). The handler re-checks the membership before it does anything: the
// person may have been removed since the work was started. The ROLE is left out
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
