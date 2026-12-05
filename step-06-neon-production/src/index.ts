import { zodStartedFirst } from "./zod-first";
import { env } from "cloudflare:workers";
import { createMcpHandler, getMcpAuthContext } from "agents/mcp/server";
import { requireMcpAuth } from "@better-auth/mcp";
import { oauthProviderAuthServerMetadata } from "@better-auth/oauth-provider";
import { createAuth } from "./auth";
import { createServer } from "./server";
import { hyperdriveDb, type Db } from "./db";
import { consentPage, signInPage } from "./pages";
import type { Identity, Role } from "./tenant";

// What the MCP handler needs for ONE request: who is calling (from the
// verified token) and the sales database (used only through db.forTenant).
interface RequestProps {
  who: Identity;
  db: Db;
}

// The MCP handler is created ONCE, and stays stateless: for every request it
// calls this factory, which reads the request's props (set below, after the
// token has been verified) and builds a fresh server for that caller only.
const mcp = createMcpHandler(() => {
  const props = getMcpAuthContext()?.props as unknown as RequestProps | undefined;
  // Can't happen: we only reach the handler after verifying the token.
  if (!props) throw new Error("No verified identity for this request");
  return createServer(props.db, props.who, listCompanyMembers(env.AUTH_DB, props.who.orgId));
});

// Admin tool helper: the people in ONE company. The company id is the caller's
// own (from the verified token), never something a tool is given.
export const listCompanyMembers = (db: D1Database, orgId: string) => async () => {
  const { results } = await db
    .prepare(
      'SELECT u.id AS userId, u.name AS name, u.email AS email, m.role AS role FROM member m JOIN "user" u ON u.id = m.userId WHERE m.organizationId = ? ORDER BY m.createdAt',
    )
    .bind(orgId)
    .all<{ userId: string; name: string; email: string; role: string }>();
  return results;
};

const json = (data: unknown, init: ResponseInit = {}) =>
  new Response(JSON.stringify(data), { ...init, headers: { "content-type": "application/json", ...init.headers } });

// Browser-based clients (like the MCP Inspector) read these from another site.
// Public clients use PKCE (no secret), so a token request from another site is
// safe. No cookies are sent cross-site, because we never allow credentials.
const withOpenCors = (res: Response) => {
  const headers = new Headers(res.headers);
  headers.set("access-control-allow-origin", "*");
  headers.set("access-control-allow-headers", "authorization, content-type, mcp-protocol-version, mcp-name");
  headers.set("access-control-allow-methods", "GET, POST, OPTIONS");
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
};

const OPEN_CORS_PATHS = new Set([
  "/api/auth/oauth2/token",
  "/api/auth/oauth2/register",
  "/api/auth/oauth2/revoke",
  "/api/auth/oauth2/introspect",
  "/api/auth/oauth2/userinfo",
  "/api/auth/jwks",
]);

// How the Worker reaches the sales database. In production: node-postgres
// through the Hyperdrive binding, logged in as app_connector. The Worker tests
// pass a recording fake instead, because the test runtime cannot reach a real
// Postgres (see test/fake-db.ts).
export type MakeDb = (env: Env) => Db;
const viaHyperdrive: MakeDb = (env) => hyperdriveDb(env.HYPERDRIVE);

export async function handle(request: Request, env: Env, ctx: ExecutionContext, makeDb: MakeDb = viaHyperdrive): Promise<Response> {
  const url = new URL(request.url);
  const base = env.BETTER_AUTH_URL;
  const path = url.pathname;
  const resource = `${base}/mcp`;
  // Built only when a route needs it. A new instance per request keeps nothing
  // shared between requests (a Worker must not reuse another request's promises).
  let built: ReturnType<typeof createAuth> | undefined;
  const getAuth = () => (built ??= createAuth(env));

  // 1. Better Auth's own endpoints (sign-in, OAuth authorize/token/register, keys).
  if (path.startsWith("/api/auth/")) {
    // Only the endpoints a browser-based client (like the MCP Inspector) must
    // call from another site. Sign-in, consent and account endpoints stay closed.
    const open = OPEN_CORS_PATHS.has(path);
    if (request.method === "OPTIONS" && open) return withOpenCors(new Response(null, { status: 204 }));
    const res = await getAuth().handler(request);
    return open ? withOpenCors(res) : res;
  }

  // 2. Discovery: where do I sign in? (RFC 9728 and RFC 8414)
  if (path.startsWith("/.well-known/oauth-protected-resource")) {
    return withOpenCors(
      json({
        resource,
        authorization_servers: [base],
        bearer_methods_supported: ["header"],
        scopes_supported: ["openid", "profile", "email", "offline_access"],
      }),
    );
  }
  if (path.startsWith("/.well-known/oauth-authorization-server")) {
    // Plugins (like CIMD) register themselves while the auth context starts up.
    // Wait for that first, or the very first answer can miss what they add.
    const auth = getAuth();
    await auth.$context;
    return withOpenCors(await oauthProviderAuthServerMetadata(auth)(request));
  }

  // 3. The two pages people see while connecting.
  if (path === "/sign-in") return signInPage();
  if (path === "/consent") return consentPage();

  // 4. The MCP endpoint: no valid token, no entry.
  if (path === "/mcp") {
    const unauthorized = (error?: string) =>
      new Response(JSON.stringify({ error: error ?? "unauthorized" }), {
        status: 401,
        headers: {
          "content-type": "application/json",
          // Tells the client where to learn how to sign in.
          "www-authenticate": `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource/mcp"${error ? `, error="${error}"` : ""}`,
        },
      });
    // requireMcpAuth (Better Auth's MCP plugin) checks the token: signature
    // with our own keys, expiry, issuer (us) and audience (this /mcp endpoint,
    // not some other server). No valid token: it answers 401 with the
    // discovery pointer. Valid token: it runs our function with its claims.
    const guarded = requireMcpAuth(getAuth(), async (req, claims) => {
      const userId = typeof claims.sub === "string" ? claims.sub : "";
      const orgId = typeof claims.org_id === "string" ? claims.org_id : "";
      if (!userId || !orgId) return unauthorized("invalid_token");

      // Role is read from the database on EVERY request, not from the token, so
      // removing or demoting someone takes effect on their next call.
      const row = await env.AUTH_DB
        .prepare("SELECT role FROM member WHERE userId = ? AND organizationId = ?")
        .bind(userId, orgId)
        .first<{ role: string }>();
      if (!row) return unauthorized("invalid_token");
      const role: Role = row.role.split(",").includes("admin") ? "admin" : "member";

      const identity: Identity = { userId, orgId, role };
      // The handler hands ctx.props to our factory: who is calling, and the database.
      const scopedCtx = {
        waitUntil: ctx.waitUntil.bind(ctx),
        passThroughOnException: ctx.passThroughOnException.bind(ctx),
        props: { who: identity, db: makeDb(env) } satisfies RequestProps,
      } as unknown as ExecutionContext;
      return mcp(req, env, scopedCtx);
    }, { resource, issuer: base });
    return guarded(request);
  }

  return new Response("Not found", { status: 404 });
}

// Reads the flag so the import above is kept by the bundler.
if (!zodStartedFirst) throw new Error("zod did not start");

export default {
  fetch: (request, env, ctx) => handle(request, env, ctx),
} satisfies ExportedHandler<Env>;
