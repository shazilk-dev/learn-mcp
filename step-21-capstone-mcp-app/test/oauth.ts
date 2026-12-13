import { exports } from "cloudflare:workers";

// A tiny OAuth client written by hand, so you can see every step a real app
// (Claude, ChatGPT) performs when you add the connector.
const BASE = "https://example.com";
const REDIRECT = "https://client.test/callback";
const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
  exports.default.fetch(`${BASE}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: BASE, ...headers },
    body: JSON.stringify(body),
  });

const b64url = (bytes: ArrayBuffer) => btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

export interface Account {
  email: string;
  cookie: string;
  token: string;
}

// Registers an OAuth client (dynamic registration), signs a person up, walks the
// authorization-code + PKCE flow, and returns the access token.
// Step 16: what a real app asks for after reading the 401 challenge: sign-in
// plus the three stockroom: scopes. A test about scopes passes fewer.
export const ALL_SCOPES = "openid offline_access stockroom:read stockroom:write stockroom:admin";

export async function signUpAndConnect(email: string, name = "Test User", scope = ALL_SCOPES): Promise<Account> {
  const reg = await post("/api/auth/oauth2/register", {
    client_name: "Test app",
    redirect_uris: [REDIRECT],
    token_endpoint_auth_method: "none",
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
  });
  if (reg.status >= 300) throw new Error(`register ${reg.status}: ${await reg.text()}`);
  const { client_id } = (await reg.json()) as { client_id: string };

  const signUp = await post("/api/auth/sign-up/email", { email, password: "correct-horse-battery", name });
  if (!signUp.ok) throw new Error(`sign-up ${signUp.status}: ${await signUp.text()}`);
  const cookie = signUp.headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .join("; ");

  const verifier = b64url(crypto.getRandomValues(new Uint8Array(32)).buffer);
  const challenge = b64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
  const params = new URLSearchParams({
    response_type: "code",
    client_id,
    redirect_uri: REDIRECT,
    scope,
    state: "xyz",
    code_challenge: challenge,
    code_challenge_method: "S256",
    resource: `${BASE}/mcp`,
  });
  let res = await exports.default.fetch(`${BASE}/api/auth/oauth2/authorize?${params}`, { headers: { cookie }, redirect: "manual" });
  let location = res.headers.get("location") ?? "";
  // First time: the server sends us to the consent page. Approve it.
  if (location.startsWith("/consent") || location.includes("/consent?")) {
    const query = new URL(location, BASE).search.slice(1);
    const consent = await post("/api/auth/oauth2/consent", { accept: true, oauth_query: query }, { cookie });
    const j = (await consent.json()) as { url?: string; redirect_uri?: string };
    location = j.url ?? j.redirect_uri ?? "";
  }
  const code = new URL(location, BASE).searchParams.get("code");
  if (!code) throw new Error(`no code; location=${location}; status=${res.status}`);

  const tokenRes = await exports.default.fetch(`${BASE}/api/auth/oauth2/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", origin: BASE },
    body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: REDIRECT, client_id, code_verifier: verifier, resource: `${BASE}/mcp` }),
  });
  const tok = (await tokenRes.json()) as { access_token?: string };
  if (!tok.access_token) throw new Error(`token ${tokenRes.status}: ${JSON.stringify(tok)}`);
  return { email, cookie, token: tok.access_token };
}
