import { getOrgAdapter } from "better-auth/plugins/organization";
import { createAuth, organizationOptions } from "./auth";
import { ToolProblem } from "./db";
import { currentRole, toRole, type Role, type TenantContext } from "./tenant";

// The roles an owner may give with an invitation. A new owner is never made
// through a tool: that stays a deliberate step in the sign-in system.
export type InviteRole = Exclude<Role, "owner">;

// ---------------------------------------------------------------------------
// PEOPLE AND COMPANIES (auth data in D1). Every statement filters on the
// company, or on the user, from the tenant context; no function takes a company
// or user id that came from a tool argument. People are named by EMAIL.
//
// Why not call auth.api.createInvitation / removeMember? Those endpoints need a
// browser session cookie. A tool call only has an access token. So we use the
// organization plugin's own data adapter and repeat its permission checks here.
// ---------------------------------------------------------------------------

export interface Member {
  userId: string;
  name: string;
  email: string;
  role: string;
}
export interface MyCompany {
  name: string;
  role: Role;
  current: boolean;
}
export interface Invitation {
  email: string;
  role: Role;
  link: string;
  expires_at: string;
}
export interface Removal {
  email: string;
  removed: boolean; // false = only a preview (confirm was not true)
  wasMember: boolean;
  pendingInvitations: number;
}

export interface Members {
  list(): Promise<Member[]>;
  myCompanies(): Promise<MyCompany[]>;
  invite(email: string, role: InviteRole): Promise<Invitation>;
  remove(email: string, confirm: boolean): Promise<Removal>;
}

export const MAX_PENDING_INVITATIONS = 100;

export function companyMembers(env: Env, who: TenantContext): Members {
  const db = env.AUTH_DB;

  // Checked again right before acting, not only when the request arrived.
  async function mustBeOwner(action: string) {
    if ((await currentRole(db, who.userId, who.orgId)) !== "owner") {
      throw new ToolProblem(`403 Forbidden: only the shop owner can ${action}. Ask the owner.`);
    }
  }

  // The cast: the context of OUR auth instance is a narrower type than the
  // general one the adapter is declared with; it is the same object.
  const plugin = async () =>
    getOrgAdapter((await createAuth(env).$context) as unknown as Parameters<typeof getOrgAdapter>[0], organizationOptions);

  return {
    async list() {
      const { results } = await db
        .prepare(
          'SELECT u.id AS userId, u.name AS name, u.email AS email, m.role AS role FROM member m JOIN "user" u ON u.id = m.userId WHERE m.organizationId = ? ORDER BY m.createdAt',
        )
        .bind(who.orgId)
        .all<Member>();
      return results;
    },

    async myCompanies() {
      const { results } = await db
        .prepare(
          "SELECT o.id AS id, o.name AS name, m.role AS role FROM member m JOIN organization o ON o.id = m.organizationId WHERE m.userId = ? ORDER BY m.createdAt",
        )
        .bind(who.userId)
        .all<{ id: string; name: string; role: string }>();
      // The ids stay on the server: no tool accepts one.
      return results.map((c) => ({ name: c.name, role: toRole(c.role), current: c.id === who.orgId }));
    },

    async invite(rawEmail, role) {
      await mustBeOwner("invite people");
      const email = rawEmail.trim().toLowerCase();
      const adapter = await plugin();
      if (await adapter.findMemberByEmail({ email, organizationId: who.orgId })) {
        throw new ToolProblem(`${email} is already a member of your company.`);
      }
      const pending = await adapter.findPendingInvitation({ email, organizationId: who.orgId });
      // Asking again for the same role gives back the same link, so a retried
      // call creates nothing new.
      let invitation = pending.find((i) => i.role === role);
      if (!invitation) {
        // A different role: the old link must stop working.
        for (const old of pending) await adapter.updateInvitation({ invitationId: old.id, status: "canceled" });
        if ((await adapter.findPendingInvitations({ organizationId: who.orgId })).length >= MAX_PENDING_INVITATIONS) {
          throw new ToolProblem("Your company has too many open invitations. Remove some with remove_member first.");
        }
        invitation = await adapter.createInvitation({
          invitation: { email, role, organizationId: who.orgId, teamIds: [] },
          user: { id: who.userId } as Parameters<typeof adapter.createInvitation>[0]["user"],
        });
      }
      return {
        email,
        role,
        link: `${env.BETTER_AUTH_URL}/invite?id=${encodeURIComponent(invitation.id)}`,
        expires_at: new Date(invitation.expiresAt).toISOString(),
      };
    },

    async remove(rawEmail, confirm) {
      await mustBeOwner("remove people");
      const email = rawEmail.trim().toLowerCase();
      const target = await db
        .prepare(
          'SELECT m.id AS memberId, m.userId AS userId, m.role AS role FROM member m JOIN "user" u ON u.id = m.userId WHERE m.organizationId = ? AND lower(u.email) = ?',
        )
        .bind(who.orgId, email)
        .first<{ memberId: string; userId: string; role: string }>();
      const open = await db
        .prepare("SELECT count(*) AS n FROM invitation WHERE organizationId = ? AND lower(email) = ? AND status = 'pending'")
        .bind(who.orgId, email)
        .first<{ n: number }>();
      const pendingInvitations = open?.n ?? 0;
      // The same words whether this email is unknown or belongs to someone in
      // another company, so the answer reveals nothing about other companies.
      if (!target && !pendingInvitations) throw new ToolProblem(`No member or open invitation with the email ${email} in your company.`);
      if (target?.userId === who.userId) {
        throw new ToolProblem("You cannot remove yourself.");
      }
      // A shop must always keep its owner, so no tool removes one.
      if (target && toRole(target.role) === "owner") {
        throw new ToolProblem(`${email} is an owner of this shop, and owners can't be removed with this tool.`);
      }
      const result = { email, wasMember: Boolean(target), pendingInvitations };
      if (!confirm) return { ...result, removed: false };

      if (target) {
        // ONE statement that deletes only while the caller is still the owner
        // and the target is still not an owner. So a role change in between
        // (the target made owner, the caller demoted) changes nothing.
        const gone = await db
          .prepare(
            "DELETE FROM member WHERE id = ?1 AND organizationId = ?2 AND instr(',' || role || ',', ',owner,') = 0 AND EXISTS (SELECT 1 FROM member c WHERE c.userId = ?3 AND c.organizationId = ?2 AND instr(',' || c.role || ',', ',owner,') > 0)",
          )
          .bind(target.memberId, who.orgId, who.userId)
          .run();
        if (!gone.meta.changes) throw new ToolProblem("Nothing was removed: the membership or your own rights changed meanwhile. Check list_company_members.");
      }
      // Take away everything that could bring the person back: their tokens and
      // consent for THIS company, and any open invitation. (Their next call is
      // refused anyway, by the membership check; this also kills the refresh
      // token, so a later new invitation doesn't revive an old connection.)
      const userId = target?.userId ?? "";
      await db.batch([
        db.prepare("DELETE FROM oauthAccessToken WHERE userId = ? AND referenceId = ?").bind(userId, who.orgId),
        db.prepare("DELETE FROM oauthRefreshToken WHERE userId = ? AND referenceId = ?").bind(userId, who.orgId),
        db.prepare("DELETE FROM oauthConsent WHERE userId = ? AND referenceId = ?").bind(userId, who.orgId),
        db.prepare("UPDATE session SET activeOrganizationId = NULL WHERE userId = ? AND activeOrganizationId = ?").bind(userId, who.orgId),
        db.prepare("UPDATE invitation SET status = 'canceled' WHERE organizationId = ? AND lower(email) = ? AND status = 'pending'").bind(who.orgId, email),
      ]);
      return { ...result, removed: true };
    },
  };
}
