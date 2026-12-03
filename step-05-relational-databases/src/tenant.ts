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
