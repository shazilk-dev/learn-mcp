import { zodStartedFirst } from "./zod-first";
import "./trace"; // step 17: plugs Cloudflare's tracer into observe.ts
import { errorType, logLine, tenantLabel, wasToolLogged } from "./observe";
import { env, exports } from "cloudflare:workers";
import { createMcpHandler, getMcpAuthContext } from "agents/mcp/server";
import { requireMcpAuth } from "@better-auth/mcp";
import { oauthProviderAuthServerMetadata } from "@better-auth/oauth-provider";
import { createAuth } from "./auth";
import { createServer } from "./server";
import { viaHyperdrive, type MakeDatabases } from "./databases";
import { companyMembers } from "./members";
import { consentPage, invitePage, selectCompanyPage, signInPage } from "./pages";
import { routeFor, type Route } from "./router";
import { settingsStore } from "./settings";
import { claimsOf, currentRole, scopesOf, type TenantContext } from "./tenant";
import { neonAudit, type AuditSink } from "./audit";
import { confirmCodec, confirmations, type Confirmations } from "./confirm";
import { REQUESTED_SCOPES } from "./tool-policy";
import { orderClock, type OrderClock, type OrderRuns } from "./order-runs";

// Phase 5: the Workflow class must be exported by the Worker's entry file.
export { PurchaseOrderWorkflow } from "./order-workflow";

// What the MCP handler needs for ONE request: the tenant context (from the
// verified token and fresh lookups) and that company's database.
interface RequestProps {
  who: TenantContext;
  route: Route;
  // Step 16: where this request's audit rows go, and the sealed confirmations.
  audit: AuditSink;
  confirm: Confirmations;
  waitUntil: (work: Promise<unknown>) => void;
  clock: OrderClock;
}

// The MCP handler is created ONCE, and stays stateless: for every request it
// calls this factory, which reads the request's props (set below, after the
// token has been verified) and builds a fresh server for that caller only.
const mcp = createMcpHandler(() => {
  const props = getMcpAuthContext()?.props as unknown as RequestProps | undefined;
  // Can't happen: we only reach the handler after verifying the token.
  if (!props) throw new Error("No verified identity for this request");
  const { who, route, audit, confirm, waitUntil, clock } = props;
  return createServer(route.db, who, {
    members: companyMembers(env, who),
    settings: settingsStore(who),
    audit,
    confirm,
    waitUntil,
    clock,
  });
});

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

// How the Worker reaches the inventory database: src/databases.ts. The Worker
// tests pass recording fakes instead, because the test runtime cannot reach a
// real Postgres (see test/fake-db.ts).
export async function handle(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  makeDatabases: MakeDatabases = viaHyperdrive,
  // Step 16: where audit rows go. Production: the company's database (Neon,
  // table audit_log). The Worker tests pass a recording sink.
  auditOverride?: AuditSink,
  // Phase 5: the purchase-order clocks. Tests pass a recording stand-in.
  runs: OrderRuns = exports.PurchaseOrderWorkflow as unknown as OrderRuns,
): Promise<Response> {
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
        scopes_supported: REQUESTED_SCOPES,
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

  // Step 18: the release check. No sign-in, and nothing about any company: only which
  // environment this is and which Worker version is answering. scripts/smoke.ts reads it
  // right after a deploy or a rollback to prove the version it expects is the live one.
  if (path === "/health") {
    return json({ ok: true, environment: env.ENVIRONMENT, version: env.VERSION?.id, tag: env.VERSION?.tag || undefined }, { headers: { "cache-control": "no-store" } });
  }

  // 3. The pages people see while connecting, and behind an invitation link.
  if (path === "/sign-in") return signInPage();
  if (path === "/select-company") return selectCompanyPage();
  if (path === "/consent") return consentPage();
  if (path === "/invite") return invitePage();

  // 4. The MCP endpoint: no valid token, no entry.
  if (path === "/mcp") {
    const unauthorized = (error?: string) =>
      new Response(JSON.stringify({ error: error ?? "unauthorized" }), {
        status: 401,
        headers: {
          "content-type": "application/json",
          // Tells the client where to learn how to sign in.
          "www-authenticate": `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource/mcp", scope="${REQUESTED_SCOPES.join(" ")}"${error ? `, error="${error}"` : ""}`,
        },
      });
    // requireMcpAuth (Better Auth's MCP plugin) checks the token: signature
    // with our own keys, expiry, issuer (us) and audience (this /mcp endpoint,
    // not some other server). No valid token: it answers 401 with the
    // discovery pointer. Valid token: it runs our function with its claims.
    const guarded = requireMcpAuth(getAuth(), async (req, claims) => {
      const claimed = claimsOf(claims);
      if (!claimed) return unauthorized("invalid_token");
      const { userId, orgId } = claimed;

      // Membership and role are read from the database on EVERY request, not
      // from the token, so removing or demoting someone takes effect on their
      // next call.
      const role = await currentRole(env.AUTH_DB, userId, orgId);
      if (!role) return unauthorized("invalid_token");

      // The shared database, locked to this company (src/router.ts).
      const requestId = crypto.randomUUID();
      const route = routeFor(orgId, makeDatabases(env));
      const who: TenantContext = { orgId, userId, role, tier: route.tier, requestId };
      // What the verified token says about itself, handed to the MCP handler as
      // `ctx.auth` (the shape agents' createMcpHandler reads). The SDK then
      // checks each tool's scope against it BEFORE the tool runs (403
      // insufficient_scope; src/guard.ts). Nothing here comes from the request body.
      const bearer = /^Bearer (.+)$/i.exec(req.headers.get("authorization") ?? "")?.[1] ?? "";
      const auth = {
        token: bearer,
        audience: resource,
        clientId: typeof claims.azp === "string" ? claims.azp : "unknown-client",
        scope: scopesOf(claims as { scope?: unknown }),
        ...(typeof claims.exp === "number" ? { expiresAt: claims.exp } : {}),
      };
      // The handler hands ctx.props to our factory.
      const scopedCtx = {
        waitUntil: ctx.waitUntil.bind(ctx),
        passThroughOnException: ctx.passThroughOnException.bind(ctx),
        auth,
        props: {
          who,
          route,
          audit: auditOverride ?? neonAudit(route.db),
          confirm: confirmations(confirmCodec(env.CONFIRM_STATE_SECRET, who)),
          waitUntil: ctx.waitUntil.bind(ctx),
          clock: orderClock(runs, who),
        } satisfies RequestProps,
      } as unknown as ExecutionContext;
      // Step 17: exactly one line per MCP request. When a tool ran, guard.ts
      // has already written its tool_call line; this covers everything else,
      // including calls that never reach a tool (a missing scope, an unknown
      // name, bad arguments).
      const started = Date.now();
      const { method, name } = await asked(req);
      const line = (status: number, type?: string) =>
        logLine("mcp_request", { method, name, status, errorType: type, tenant: tenantLabel(orgId), userId, requestId, ms: Date.now() - started, environment: env.ENVIRONMENT });
      try {
        const response = await mcp(req, env, scopedCtx);
        if (!wasToolLogged(who)) line(response.status);
        return response;
      } catch (error) {
        line(500, errorType(error));
        throw error;
      }
    }, { resource, issuer: base, challengeScopes: REQUESTED_SCOPES });
    return guarded(request);
  }

  return new Response("Not found", { status: 404 });
}

// Which method (and which tool, resource or prompt) was asked for. 2026-07-28
// clients say so in headers; for older ones we read it from a COPY of the body.
// Only the method and the name are kept: never the arguments.
async function asked(req: Request): Promise<{ method: string; name?: string }> {
  let method = req.headers.get("mcp-method");
  let name = req.headers.get("mcp-name");
  if (!method && req.method === "POST") {
    const body = (await req
      .clone()
      .json()
      .catch(() => null)) as { method?: unknown; params?: { name?: unknown } } | null;
    if (typeof body?.method === "string") method = body.method;
    if (typeof body?.params?.name === "string") name = body.params.name;
  }
  // Cut short: both are text the caller chose.
  return { method: (method ?? "unknown").slice(0, 60), ...(name ? { name: name.slice(0, 120) } : {}) };
}

// Reads the flag so the import above is kept by the bundler.
if (!zodStartedFirst) throw new Error("zod did not start");

export default {
  fetch: (request, env, ctx) => handle(request, env, ctx),
} satisfies ExportedHandler<Env>;
