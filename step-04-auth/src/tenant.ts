// WHO is calling. Built once per request from the verified token plus a fresh
// database lookup (see identity in index.ts). Tools get this object; they never
// accept a company or user id as an argument, because a model (or an attacker
// writing text the model reads) could put someone else's id there.

export type Role = "member" | "admin";

export interface Identity {
  userId: string;
  orgId: string;
  role: Role;
}

// Every KV key starts with the company, then the user (AGENTS.md "Names").
// Only this helper builds the prefix, so it cannot be written differently in
// two places. The ids come from Better Auth, never from tool input.
export const notePrefix = (who: Pick<Identity, "orgId" | "userId">) =>
  `org:${who.orgId}:user:${who.userId}:note:`;
