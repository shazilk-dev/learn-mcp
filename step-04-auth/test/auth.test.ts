import { exports } from "cloudflare:workers";
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { signUpAndConnect, type Account } from "./oauth";
import { fetchClientMetadataDocument } from "../src/cimd-fetch";

const BASE = "https://example.com";
const VERSION = "2026-07-28";
const META = {
  "io.modelcontextprotocol/protocolVersion": VERSION,
  "io.modelcontextprotocol/clientInfo": { name: "auth-test", version: "1.0.0" },
  "io.modelcontextprotocol/clientCapabilities": {},
};

// Calls an MCP tool with a given token (or none).
async function call(token: string | null, method: string, params: Record<string, unknown> = {}, name?: string) {
  const res = await exports.default.fetch(`${BASE}/mcp`, {
    method: "POST",
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": VERSION,
      "mcp-method": method,
      ...(name ? { "mcp-name": name } : {}),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: { ...params, _meta: META } }),
  });
  return res;
}
// Always read a response body to the end: an unread body keeps the connection
// busy and can make a later request in the same test run wait forever.
const status = async (token: string | null, method: string) => {
  const res = await call(token, method);
  await res.text();
  return { code: res.status, challenge: res.headers.get("www-authenticate") };
};
const tool = async (token: string, name: string, args: Record<string, unknown> = {}) => {
  const res = await call(token, "tools/call", { name, arguments: args }, name);
  expect(res.status).toBe(200);
  return ((await res.json()) as { result: { isError?: boolean; content: { text: string }[]; structuredContent?: any } }).result;
};

let alice: Account; // admin of her own company
let bob: Account; // admin of HIS OWN, different company

beforeAll(async () => {
  alice = await signUpAndConnect("alice@example.com", "Alice");
  bob = await signUpAndConnect("bob@example.com", "Bob");
});

describe("who may call /mcp", () => {
  it("answers 401 with discovery info when there is no token", async () => {
    const res = await status(null, "tools/list");
    expect(res.code).toBe(401);
    expect(res.challenge).toContain(`resource_metadata="${BASE}/.well-known/oauth-protected-resource/mcp"`);
  });

  it("answers 401 for a garbage token and for a token signed by someone else", async () => {
    expect((await status("not-a-token", "tools/list")).code).toBe(401);
    const forged = alice.token.split(".").slice(0, 2).join(".") + ".AAAA";
    expect((await status(forged, "tools/list")).code).toBe(401);
  });

  it("serves the discovery documents clients look for", async () => {
    const prm = await exports.default.fetch(`${BASE}/.well-known/oauth-protected-resource/mcp`);
    const meta = (await prm.json()) as { resource: string; authorization_servers: string[] };
    expect(meta.resource).toBe(`${BASE}/mcp`);
    expect(meta.authorization_servers).toEqual([BASE]);
    const as = await exports.default.fetch(`${BASE}/.well-known/oauth-authorization-server`);
    expect(as.status).toBe(200);
    const asMeta = (await as.json()) as { issuer: string; authorization_endpoint: string; registration_endpoint?: string; code_challenge_methods_supported?: string[] };
    expect(asMeta.issuer).toBe(BASE);
    expect(asMeta.authorization_endpoint).toContain("/api/auth/oauth2/authorize");
    expect(asMeta.code_challenge_methods_supported).toContain("S256");
  });
});

describe("each person's notes stay their own", () => {
  it("one user cannot list, read or delete another user's note", async () => {
    const created = await tool(alice.token, "create_note", { title: "Alice private", body: "secret pricing" });
    const id = created.structuredContent.note.id as string;

    // Bob's list is empty, and Bob cannot read or delete Alice's id.
    const list = await tool(bob.token, "list_notes");
    expect(list.structuredContent.notes).toEqual([]);
    const read = await tool(bob.token, "get_note", { id });
    expect(read.isError).toBe(true);
    const del = await tool(bob.token, "delete_note", { id });
    expect(del.isError).toBe(true);

    // And Alice's note is still there.
    const still = await tool(alice.token, "get_note", { id });
    expect(still.isError).toBeFalsy();
  });

  it("one user cannot read another user's note through a resource address either", async () => {
    const created = await tool(alice.token, "create_note", { title: "Alice resource", body: "secret" });
    const id = created.structuredContent.note.id as string;
    const uri = `note://${id}`;
    const asBob = await call(bob.token, "resources/read", { uri }, uri);
    const body = (await asBob.json()) as { result?: unknown; error?: unknown };
    expect(body.result).toBeUndefined();
    expect(body.error).toBeDefined();
    const asAlice = await call(alice.token, "resources/read", { uri }, uri);
    expect(((await asAlice.json()) as { result?: unknown }).result).toBeDefined();
  });

  it("stores each key under org:<orgId>:user:<userId>:note:", async () => {
    await tool(alice.token, "create_note", { title: "Key check", body: "x" });
    const keys = await env.NOTES.list({ prefix: "org:" });
    expect(keys.keys.length).toBeGreaterThan(0);
    for (const k of keys.keys) expect(k.name).toMatch(/^org:[^:]+:user:[^:]+:note:[a-f0-9]{8}$/);
    expect((await env.NOTES.list({ prefix: "note:" })).keys).toEqual([]);
  });
});

describe("roles", () => {
  it("lets an admin list the members of their own company only", async () => {
    const res = await tool(alice.token, "list_company_members");
    expect(res.isError).toBeFalsy();
    const emails = res.structuredContent.members.map((m: { email: string }) => m.email);
    expect(emails).toEqual(["alice@example.com"]);
  });

  it("refuses a plain member with a 403-style error", async () => {
    // Demote Bob to a plain member directly in the database, as an admin would.
    await env.AUTH_DB.prepare('UPDATE member SET role = ? WHERE userId = (SELECT id FROM "user" WHERE email = ?)').bind("member", "bob@example.com").run();
    const res = await tool(bob.token, "list_company_members");
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toContain("403");
  });

  it("applies a removal on the very next call, even with a still-valid token", async () => {
    await env.AUTH_DB.prepare('DELETE FROM member WHERE userId = (SELECT id FROM "user" WHERE email = ?)').bind("bob@example.com").run();
    expect((await status(bob.token, "tools/list")).code).toBe(401);
  });
});

// The path a real person takes in the browser: the app sends them to authorize,
// they land on our /sign-in page, create an account, get sent back to authorize
// with the same signed request, then approve on /consent and the app gets a code.
describe("browser sign-in path", () => {
  const B = BASE;
  const post = (p: string, body: unknown, h: Record<string, string> = {}) =>
    exports.default.fetch(B + p, { method: "POST", headers: { "content-type": "application/json", origin: B, ...h }, body: JSON.stringify(body) });
  it("browser path: authorize -> /sign-in -> sign up -> authorize?signed -> consent", async () => {
    const reg = await post("/api/auth/oauth2/register",{client_name:"x",redirect_uris:["https://client.test/cb"],token_endpoint_auth_method:"none",grant_types:["authorization_code"],response_types:["code"]});
    const { client_id } = await reg.json() as any;
    const q = new URLSearchParams({response_type:"code",client_id,redirect_uri:"https://client.test/cb",scope:"openid",state:"s",code_challenge:"E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",code_challenge_method:"S256",resource:B+"/mcp"});
    let r = await exports.default.fetch(`${B}/api/auth/oauth2/authorize?${q}`,{redirect:"manual"}); await r.text();
    const loc1 = r.headers.get("location")!; expect(loc1.startsWith("/sign-in?")).toBe(true);
    const su = await post("/api/auth/sign-up/email",{email:"p@example.com",password:"correct-horse-battery",name:"P"}); await su.text();
    const cookie = su.headers.getSetCookie().map(c=>c.split(";")[0]).join("; ");
    const search = new URL(loc1,B).search;
    r = await exports.default.fetch(`${B}/api/auth/oauth2/authorize${search}`,{headers:{cookie},redirect:"manual"}); await r.text();
    const loc2 = r.headers.get("location")!;
    expect(loc2).toContain("/consent");
    const c = await post("/api/auth/oauth2/consent",{accept:true,oauth_query:new URL(loc2,B).search.slice(1)},{cookie});
    const j = await c.json() as any;
    expect(j.url ?? j.redirect_uri).toContain("code=");
  });
});

describe("client registration", () => {
  it("advertises Client ID Metadata Documents, with registration only as a fallback", async () => {
    const res = await exports.default.fetch(`${BASE}/.well-known/oauth-authorization-server`);
    const meta = (await res.json()) as { client_id_metadata_document_supported?: boolean; registration_endpoint?: string };
    expect(meta.client_id_metadata_document_supported).toBe(true);
    expect(meta.registration_endpoint).toBe(`${BASE}/api/auth/oauth2/register`);
  });

  it("refuses to fetch a client_id URL that points at a private or insecure place (SSRF guard)", async () => {
    for (const bad of ["http://example.org/client.json", "https://localhost/c.json", "https://127.0.0.1/c.json", "https://10.0.0.5/c.json", "https://169.254.169.254/latest", "https://user:pw@example.org/c.json"]) {
      await expect(fetchClientMetadataDocument(bad)).rejects.toThrow(/Refusing/);
    }
  });
});

describe("cross-site access", () => {
  it("opens CORS only on the endpoints browser clients need, never on sign-in or account endpoints", async () => {
    const token = await exports.default.fetch(`${BASE}/api/auth/oauth2/token`, { method: "OPTIONS", headers: { origin: "https://inspector.test" } });
    await token.text();
    expect(token.headers.get("access-control-allow-origin")).toBe("*");
    for (const path of ["/api/auth/sign-in/email", "/api/auth/oauth2/consent", "/api/auth/oauth2/get-consents"]) {
      const res = await exports.default.fetch(`${BASE}${path}`, { method: "OPTIONS", headers: { origin: "https://evil.test" } });
      await res.text();
      expect(res.headers.get("access-control-allow-origin")).toBeNull();
    }
  });
});
