import { betterAuth } from "better-auth";
import { jwt } from "better-auth/plugins/jwt";
import { organization } from "better-auth/plugins/organization";
import { mcp } from "@better-auth/mcp";
import { cimd } from "@better-auth/cimd";
import { fetchClientMetadataDocument } from "./cimd-fetch";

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
          // the admin. (README: "a first sign-in creates a personal company".)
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
      // Companies and roles. The creator of a company becomes its admin.
      organization({ creatorRole: "admin", roles: undefined }),
      // Signs the access tokens, publishes the keys at /api/auth/jwks.
      jwt({ jwt: { issuer: baseURL }, disableSettingJwtHeader: true }),
      // mcp() is Better Auth's OAuth provider set up for MCP servers (it builds
      // on oauthProvider(), so we must not add both).
      mcp({
        loginPage: "/sign-in",
        consentPage: "/consent",
        // The only thing a token may be used for: our MCP endpoint.
        resource: mcpResource,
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
        // The company chosen at sign-in travels inside the token. Tools read
        // it from the VERIFIED token, never from tool arguments.
        // (For now a person's company is their first one. A company picker
        // can plug in here later: this is the only place that decides it.)
        postLogin: {
          page: "/sign-in",
          shouldRedirect: () => false,
          consentReferenceId: async ({ user }) => {
            const row = await env.AUTH_DB
              .prepare("SELECT organizationId FROM member WHERE userId = ? ORDER BY createdAt LIMIT 1")
              .bind(user.id)
              .first<{ organizationId: string }>();
            return row?.organizationId;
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
