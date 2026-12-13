import { betterAuth } from "better-auth";
import { APIError } from "better-auth/api";
import { jwt } from "better-auth/plugins/jwt";
import { organization } from "better-auth/plugins/organization";
import { mcp } from "@better-auth/mcp";
import { cimd } from "@better-auth/cimd";
import { fetchClientMetadataDocument } from "./cimd-fetch";
import { REQUESTED_SCOPES } from "./tool-policy";

// Companies and roles. The creator of a company becomes its OWNER (step 21:
// the shop has three roles, owner, manager = admin and staff = member).
// Invitations are accepted with the secret link (there is no email sender, so
// emails are not verified; see TENANCY.md, section 6). Also used by members.ts.
export const organizationOptions = {
  creatorRole: "owner",
  roles: undefined,
  invitationExpiresIn: 60 * 60 * 48,
  requireEmailVerificationOnInvitation: false,
};

// The companies a person belongs to right now, oldest first.
export async function companiesOf(db: D1Database, userId: string): Promise<string[]> {
  const { results } = await db
    .prepare("SELECT organizationId FROM member WHERE userId = ? ORDER BY createdAt")
    .bind(userId)
    .all<{ organizationId: string }>();
  return results.map((r) => r.organizationId);
}

// The company a new token will speak for: the one picked on /select-company if
// the person really belongs to it, or their only company. Otherwise undefined.
export function chosenCompany(companies: string[], active: unknown): string | undefined {
  if (typeof active === "string" && companies.includes(active)) return active;
  return companies.length === 1 ? companies[0] : undefined;
}

// Better Auth is both our sign-in system AND the OAuth server that Claude and
// ChatGPT talk to. It stores everything in the D1 database (binding AUTH_DB).
// The secret and the public URL come from Worker settings, never from code.
export function createAuth(env: Env) {
  const baseURL = env.BETTER_AUTH_URL;
  const mcpResource = `${baseURL}/mcp`;

  const auth = betterAuth({
    baseURL,
    secret: env.BETTER_AUTH_SECRET,
    database: env.AUTH_DB,
    emailAndPassword: { enabled: true, minPasswordLength: 10 },
    // The jwt plugin's own /token endpoint is for app sessions, not OAuth.
    // The docs say to switch it off so the only token endpoint is OAuth's.
    disabledPaths: ["/token"],

    databaseHooks: {
      user: {
        create: {
          // First sign-in: give the new user a personal company where they are
          // the owner. (README: "a first sign-in creates a personal company".)
          after: async (user) => {
            await auth.api.createOrganization({
              body: {
                name: `${user.name || user.email}'s company`,
                slug: `personal-${user.id.toLowerCase()}`,
                userId: user.id,
              },
            });
          },
        },
      },
    },

    plugins: [
      organization(organizationOptions),
      // Signs the access tokens, publishes the keys at /api/auth/jwks.
      jwt({ jwt: { issuer: baseURL }, disableSettingJwtHeader: true }),
      // mcp() is Better Auth's OAuth provider set up for MCP servers (it builds
      // on oauthProvider(), so we must not add both).
      mcp({
        loginPage: "/sign-in",
        consentPage: "/consent",
        // The only thing a token may be used for: our MCP endpoint.
        resource: mcpResource,
        // Step 16: what an app may ask for. openid and friends sign the person
        // in; the three stockroom: scopes say what the app may do (read,
        // change their own work, change the company), and each tool names the
        // one it needs (src/tool-policy.ts).
        scopes: REQUESTED_SCOPES,
        // Every app that registers itself is allowed to ask for tokens for our
        // MCP endpoint, and only for that.
        clientRegistrationDefaultResources: [mcpResource],
        clientRegistrationAllowedResources: [mcpResource],
        // Client registration. The preferred way is CIMD (the cimd plugin
        // below): the app's client_id is a URL to its own description, so
        // nothing is stored up front. Dynamic Client Registration is kept ONLY
        // as the fallback the 2026-07-28 spec still allows for older clients.
        allowDynamicClientRegistration: true,
        allowUnauthenticatedClientRegistration: true,
        // The company chosen at sign-in travels inside the token (and stays on
        // its refresh token). Tools read it from the VERIFIED token, never from
        // tool arguments. This is the only place that decides it.
        postLogin: {
          page: "/select-company",
          // Someone with several companies is asked on EVERY new connection.
          shouldRedirect: async ({ user, session, isContinuation }) => {
            const companies = await companiesOf(env.AUTH_DB, user.id);
            if (!chosenCompany(companies, session.activeOrganizationId)) return companies.length > 0;
            return !isContinuation && companies.length > 1;
          },
          // Checked against the membership table, whatever the session says.
          // No valid company: no code, no token.
          consentReferenceId: async ({ user, session }) => {
            const company = chosenCompany(await companiesOf(env.AUTH_DB, user.id), session.activeOrganizationId);
            if (!company) throw new APIError("FORBIDDEN", { error: "access_denied", error_description: "Choose a company you belong to." });
            return company;
          },
        },
        customAccessTokenClaims: ({ referenceId }) => ({ org_id: referenceId }),
      }),
      // Client ID Metadata Documents, checked against the MCP 2026-07-28 rules.
      cimd({ fetchClientMetadataResource: fetchClientMetadataDocument, metadataProfile: "mcp-2026-07-28" }),
    ],
  });
  return auth;
}

export type Auth = ReturnType<typeof createAuth>;
