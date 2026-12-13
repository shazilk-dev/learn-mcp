import { zodStartedFirst } from "./zod-first";
import "./trace"; // step 17: plugs Cloudflare's tracer into observe.ts
import { errorType, logLine, tenantLabel, wasToolLogged } from "./observe";
import { env, exports } from "cloudflare:workers";
import { createMcpHandler, getMcpAuthContext } from "agents/mcp/server";
import { requireMcpAuth } from "@better-auth/mcp";
import { oauthProviderAuthServerMetadata } from "@better-auth/oauth-provider";
import { createAuth } from "./auth";
import { createServer } from "./server";
import { embedderFor } from "./embeddings";
import { describeDbError } from "./db";
import { viaHyperdrive, type MakeDatabases } from "./databases";
import { companyMembers } from "./members";
import { consentPage, invitePage, selectCompanyPage, signInPage } from "./pages";
import { resolveRoute, type Databases, type Route } from "./router";
import { settingsStore } from "./settings";
import { claimsOf, currentRole, scopesOf, type TenantContext } from "./tenant";
import { neonAudit, type AuditSink } from "./audit";
import { confirmCodec, confirmations, type Confirmations } from "./confirm";
import { REQUESTED_SCOPES } from "./tool-policy";
import { userStateFor } from "./user-state";
import { consumeImports } from "./import-consumer";
import { consumeEvents, type Send } from "./event-delivery";
import { companyEventsFor } from "./company-events";
import type { ReportRuns } from "./report-tools";
import { companyBilling, type Billing } from "./billing";
import { staticBillingPage, upgradePage } from "./billing-pages";
import { neonPlans } from "./billing-store";
import type { PlanSource } from "./plans";
import { stripeGateway, type PaymentGateway } from "./stripe-gateway";
import { handleStripeWebhook } from "./stripe-webhook";
import { upgradeLinks } from "./upgrade-link";
import { usageFor } from "./usage-meter";

// The Workers runtime needs the Durable Object and Workflow classes exported by
// the entry file.
export { UserState } from "./user-state";
export { SalesReportWorkflow } from "./report-workflow";
export { CompanyEvents } from "./company-events";
export { UsageMeter } from "./usage-meter";

// What the MCP handler needs for ONE request: the tenant context (from the
// verified token and fresh lookups) and that company's database.
interface RequestProps {
  who: TenantContext;
  route: Route;
  // Step 12: this request's queue (a test hands in a recording one).
  imports: Env["ORDER_IMPORTS"];
  // Step 13: the report Workflow (a test hands in a recording one).
  reports: ReportRuns;
  // Step 15: how events are queued and how a webhook is called.
  events: Env["EVENTS"];
  send: Send;
  // Step 16: where this request's audit rows go, and the sealed confirmations.
  audit: AuditSink;
  confirm: Confirmations;
  // Step 20: the company's plan and usage.
  billing: Billing;
  waitUntil: (work: Promise<unknown>) => void;
}

// The MCP handler is created ONCE, and stays stateless: for every request it
// calls this factory, which reads the request's props (set below, after the
// token has been verified) and builds a fresh server for that caller only.
const mcp = createMcpHandler(() => {
  const props = getMcpAuthContext()?.props as unknown as RequestProps | undefined;
  // Can't happen: we only reach the handler after verifying the token.
  if (!props) throw new Error("No verified identity for this request");
  const { who, route, imports, reports, events, send, audit, confirm, billing, waitUntil } = props;
  return createServer(route.db, who, {
    members: companyMembers(env, who),
    settings: settingsStore(env.SETTINGS_KV, who),
    embedder: embedderFor(env),
    // Step 11: who.orgId and who.userId come from the verified token.
    userState: userStateFor(exports.UserState, who),
    // Step 12: the queue that this same Worker consumes (queue() below).
    imports,
    // Step 13: the Workflow that builds year-end reports, in this same Worker.
    reports,
    // Step 15: this company's subscriptions (a Durable Object named from the verified company), the queue and the webhook caller.
    events: { queue: events, company: companyEventsFor(exports.CompanyEvents, who), send },
    audit,
    confirm,
    billing,
    waitUntil,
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

// How the Worker reaches the sales databases: src/databases.ts. The Worker
// tests pass recording fakes instead, because the test runtime cannot reach a
// real Postgres (see test/fake-db.ts).
// The report Workflow is this Worker's own class, reached through `exports`
// (cf's typed way to the Worker's own Durable Objects and Workflows).
export async function handle(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  makeDatabases: MakeDatabases = viaHyperdrive,
  reports: ReportRuns = exports.SalesReportWorkflow,
  // Step 15: how a webhook is called. Production: fetch. Tests pass a recording fake.
  send: Send = (url, init) => fetch(url, init),
  // Step 16: where audit rows go. Production: this company's own database
  // (Neon, table audit_log). The Worker tests pass a recording sink.
  auditOverride?: AuditSink,
  // Step 20: tests pass a fake plan list and a fake Stripe.
  billingOverride: { plans?: PlanSource; gateway?: PaymentGateway } = {},
): Promise<Response> {
  const url = new URL(request.url);
  const base = env.BETTER_AUTH_URL;
  const path = url.pathname;
  const resource = `${base}/mcp`;
  // Built only when a route needs it. A new instance per request keeps nothing
  // shared between requests (a Worker must not reuse another request's promises).
  let built: ReturnType<typeof createAuth> | undefined;
  const getAuth = () => (built ??= createAuth(env));
  // Step 20. Secrets are read here and passed down (ARCHITECTURE.md, rule 3).
  const gateway = () => billingOverride.gateway ?? stripeGateway(env.STRIPE_SECRET_KEY ?? "", env.STRIPE_WEBHOOK_SECRET ?? "");
  const links = () => upgradeLinks(env.CONFIRM_STATE_SECRET, base);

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

  // Step 20: Stripe's webhook. No sign-in: the signature is the proof.
  if (path === "/stripe/webhook") return handleStripeWebhook(request, { gateway: gateway(), db: makeDatabases(env).shared });

  // Step 20: billing pages (outside any chat) and the legal pages.
  if (path === "/billing/upgrade") {
    const db = makeDatabases(env).shared;
    return upgradePage(request, { auth: getAuth, authDb: env.AUTH_DB, links: links(), plans: billingOverride.plans ?? neonPlans(db), db, gateway: gateway(), baseUrl: base });
  }
  const staticPage = staticBillingPage(path);
  if (staticPage) return staticPage;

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

      // Which database is this company's? If that can't be answered for
      // certain, refuse the request: never guess.
      const requestId = crypto.randomUUID();
      let route: Route;
      const databases = makeDatabases(env);
      try {
        route = await resolveRoute(orgId, databases, env.SETTINGS_KV);
      } catch (error) {
        logLine("problem", { problem: `routing_${describeDbError(error)}`, tenant: tenantLabel(orgId), userId, requestId, errorType: errorType(error) });
        return json({ error: "temporarily_unavailable", error_description: "The company database cannot be reached right now. Try again in a moment." }, { status: 503, headers: { "retry-after": "5" } });
      }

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
          imports: env.ORDER_IMPORTS,
          reports,
          events: env.EVENTS,
          send,
          audit: auditOverride ?? neonAudit(route.db),
          confirm: confirmations(confirmCodec(env.CONFIRM_STATE_SECRET, who)),
          // Billing lives in the shared database for every company (migration 0020).
          billing: companyBilling(who, {
            plans: billingOverride.plans ?? neonPlans(databases.shared),
            usage: usageFor(exports.UsageMeter, who),
            links: links(),
            linksOn: env.UPGRADE_LINKS !== "off",
          }),
          waitUntil: ctx.waitUntil.bind(ctx),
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

// Two queues, two jobs: order imports (step 12) and event delivery (step 15).
// A named function with a written-out return type, because cf types
// `exports` from this file's own exports (see cloudflare.config.ts), so a
// type inferred from `exports.CompanyEvents` here would refer to itself.
async function onQueue(batch: MessageBatch, env: Env): Promise<void> {
  if (!batch.queue.includes("-events")) return consumeImports(batch, env, viaHyperdrive(env));
  const send: Send = (url, init) => fetch(url, init);
  return consumeEvents(batch, env, { databases: viaHyperdrive(env), company: (orgId) => companyEventsFor(exports.CompanyEvents, { orgId }), send });
}

export default {
  fetch: (request, env, ctx) => handle(request, env, ctx),
  queue: onQueue,
} satisfies ExportedHandler<Env>;
