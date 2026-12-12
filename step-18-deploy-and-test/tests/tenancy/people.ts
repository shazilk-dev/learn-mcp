// Test helpers: people with real accounts in the local D1, who connect apps
// through the real OAuth flow, including the "which company?" page.
import { saidYes } from "../../test/confirm-helper";
import { env, exports } from "cloudflare:workers";
import { expect } from "vitest";
import { fetchWorker } from "../../test/worker";

export const BASE = "https://example.com";
const REDIRECT = "https://client.test/callback";
const PASSWORD = "correct-horse-battery";
const VERSION = "2026-07-28";

// Every answer's body is read: an unread body can make a later request hang.
export async function post(path: string, body: unknown, cookie = "") {
  const res = await exports.default.fetch(`${BASE}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: BASE, ...(cookie ? { cookie } : {}) },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let json: any = {};
  try {
    json = JSON.parse(text);
  } catch {}
  return { status: res.status, json, text, cookies: res.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ") };
}

export interface Person {
  email: string;
  userId: string;
  ownOrg: string; // the personal company made at sign-up
  cookie: string;
}

export async function signUp(email: string, name: string): Promise<Person> {
  const res = await post("/api/auth/sign-up/email", { email, password: PASSWORD, name });
  expect(res.status, res.text).toBe(200);
  const userId = res.json.user.id as string;
  const org = await env.AUTH_DB.prepare("SELECT organizationId AS id FROM member WHERE userId = ? ORDER BY createdAt LIMIT 1").bind(userId).first<{ id: string }>();
  return { email, userId, ownOrg: org!.id, cookie: res.cookies };
}

const b64url = (bytes: ArrayBuffer) => btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const tokenRequest = (params: Record<string, string>) =>
  exports.default.fetch(`${BASE}/api/auth/oauth2/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", origin: BASE },
    body: new URLSearchParams({ ...params, resource: `${BASE}/mcp` }),
  });

export async function startConnection(person: Person) {
  const reg = await post("/api/auth/oauth2/register", {
    client_name: "Test app",
    redirect_uris: [REDIRECT],
    token_endpoint_auth_method: "none",
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
  });
  const clientId = reg.json.client_id as string;
  const verifier = b64url(crypto.getRandomValues(new Uint8Array(32)).buffer);
  const challenge = b64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
  const params = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: REDIRECT,
    scope: "openid offline_access stockroom:read stockroom:write stockroom:admin",
    state: "xyz",
    code_challenge: challenge,
    code_challenge_method: "S256",
    resource: `${BASE}/mcp`,
  });
  const res = await exports.default.fetch(`${BASE}/api/auth/oauth2/authorize?${params}`, { headers: { cookie: person.cookie }, redirect: "manual" });
  await res.text();
  return { clientId, verifier, location: res.headers.get("location") ?? "" };
}

export interface Connection {
  token: string;
  refresh: string;
  clientId: string;
  askedForCompany: boolean;
}

// Connects an app. `company` is what the person clicks on /select-company.
export async function connect(person: Person, company?: string): Promise<Connection> {
  const start = await startConnection(person);
  let location = start.location;
  const askedForCompany = location.includes("/select-company");
  if (askedForCompany) {
    const set = await post("/api/auth/organization/set-active", { organizationId: company }, person.cookie);
    expect(set.status, set.text).toBe(200);
    const next = await post("/api/auth/oauth2/continue", { postLogin: true, oauth_query: new URL(location, BASE).search.slice(1) }, person.cookie);
    location = next.json.url ?? next.json.redirect_uri ?? "";
  }
  if (location.includes("/consent")) {
    const consent = await post("/api/auth/oauth2/consent", { accept: true, oauth_query: new URL(location, BASE).search.slice(1) }, person.cookie);
    location = consent.json.url ?? consent.json.redirect_uri ?? "";
  }
  const code = new URL(location, BASE).searchParams.get("code");
  expect(code, `no code; ended at ${location}`).toBeTruthy();
  const res = await tokenRequest({ grant_type: "authorization_code", code: code!, redirect_uri: REDIRECT, client_id: start.clientId, code_verifier: start.verifier });
  const tok = (await res.json()) as { access_token: string; refresh_token: string };
  expect(tok.access_token).toBeTruthy();
  return { token: tok.access_token, refresh: tok.refresh_token, clientId: start.clientId, askedForCompany };
}

export async function refresh(c: Connection) {
  const res = await tokenRequest({ grant_type: "refresh_token", refresh_token: c.refresh, client_id: c.clientId });
  return { status: res.status, json: (await res.json()) as { access_token?: string; refresh_token?: string } };
}

export const companyOf = (token: string): string => JSON.parse(atob(token.split(".")[1]!.replace(/-/g, "+").replace(/_/g, "/"))).org_id;

export async function mcp(token: string, method: string, params: Record<string, unknown> = {}, name?: string) {
  const res = await fetchWorker(`${BASE}/mcp`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": VERSION,
      "mcp-method": method,
      ...(name ? { "mcp-name": name } : {}),
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method,
      params: {
        ...params,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": VERSION,
          "io.modelcontextprotocol/clientInfo": { name: "tenancy-test", version: "1.0.0" },
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    }),
  });
  const text = await res.text();
  let body: any = {};
  try {
    body = JSON.parse(text);
  } catch {}
  return { status: res.status, body };
}

type ToolReply = { isError?: boolean; content: { text: string }[]; structuredContent?: any };
async function toolOnce(token: string, name: string, args: Record<string, unknown>) {
  const res = await mcp(token, "tools/call", { name, arguments: args }, name);
  expect(res.status).toBe(200);
  return res.body.result as ToolReply;
}
// Says "yes" when a destructive tool asks to confirm (see test/confirm-helper.ts).
export const tool = (token: string, name: string, args: Record<string, unknown> = {}) => saidYes((a) => toolOnce(token, name, a), args);
