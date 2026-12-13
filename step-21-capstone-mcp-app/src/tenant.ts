// WHO is calling, and for WHICH company. Built once per request from the
// verified token plus fresh database lookups (see resolveTenant), then handed
// to every tool and resource. They never accept a company or user id as an
// argument, because a model (or an attacker writing text the model reads) could
// put someone else's id there.

// The three shop roles (PLAN.md 2.2), as Better Auth's organization plugin
// names them:
//   member = staff    (see stock and orders, add to orders, record sales, deliveries, counts)
//   admin  = manager  (staff rights + approve up to the approval limit, cancel, edit catalog)
//   owner  = owner    (everything, including approving above the limit, settings and people)
export type Role = "member" | "admin" | "owner";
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

// A company can have several roles in one text, e.g. "admin,member": the
// strongest one counts. Anything unknown counts as staff (fails closed).
export function toRole(stored: string): Role {
  const roles = stored.split(",").map((r) => r.trim());
  if (roles.includes("owner")) return "owner";
  if (roles.includes("admin")) return "admin";
  return "member";
}

// Roles in order of rights, so "at least a manager" is one comparison.
const RANK: Record<Role, number> = { member: 0, admin: 1, owner: 2 };
export const hasRole = (who: Pick<TenantContext, "role">, atLeast: Role): boolean => RANK[who.role] >= RANK[atLeast];

// How the shop says it (in tool answers and errors).
export const ROLE_NAME: Record<Role, string> = { member: "staff", admin: "manager", owner: "owner" };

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

// The id of a purchase order's Workflow run (the order's clock). Built from the
// verified company and the order's own row id, never from tool input. Workflow
// ids allow only letters, digits, - and _ (up to 100 characters), so no colons
// here (PLAN.md Phase 0). A company id with any other character is refused,
// rather than changed into something that could match another company's run.
export function poRunId(orgId: string, poId: number): string {
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(orgId)) throw new Error("A company id this server can't name a Workflow run after");
  if (!Number.isSafeInteger(poId) || poId <= 0) throw new Error("Not an order id");
  return `org-${orgId}-po-${poId}`;
}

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
