// Step 18: the smoke test. Run it right after a deploy or a rollback, against a
// real server:
//
//   npm run smoke -- --url https://<worker>.<subdomain>.workers.dev --env staging
//   npm run smoke -- --url ... --env production --version <worker version id>
//
// It needs NO sign-in and writes nothing, so CI can run it. It proves the five
// things that break first after a release:
//   1. /health answers, and it is the environment you meant to test
//   2. (with --version) it is the Worker version you meant to be live
//   3. sign-in discovery points at THIS server's own /mcp address
//   4. /mcp refuses a request with no token (the door is closed)
//   5. /mcp refuses a made-up token (the door is closed to forgeries too)
//
// What it cannot do: call a tool, because that needs a person's token. The
// signed-in half of the smoke test (list the tools, make one read call as a test
// user) is `npm run evals -- --part live` and the manual plan in TEST-PLAN.md (Phase 8).
// (An empty export makes this file a module, so it may use top-level await.)
export {};
const arg = (name: string) => {
  const at = process.argv.indexOf(`--${name}`);
  return at > 0 ? process.argv[at + 1] : undefined;
};
const base = (arg("url") ?? process.env.SMOKE_URL ?? "").replace(/\/(mcp)?$/, "");
const expectEnv = arg("env");
const expectVersion = arg("version");
if (!base || !/^https:\/\//.test(base) || (expectEnv !== "staging" && expectEnv !== "production")) {
  console.error("Usage: npm run smoke -- --url https://<worker>.<subdomain>.workers.dev --env staging|production [--version <id>]");
  process.exit(2);
}

let failed = 0;
const check = (ok: boolean, what: string, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${what}${detail ? `  (${detail})` : ""}`);
  if (!ok) failed++;
};
const patient = async (url: string, init?: RequestInit): Promise<Response> => {
  // A fresh deploy can take a few seconds to reach the edge: try a few times.
  for (let attempt = 1; ; attempt++) {
    try {
      return await fetch(url, { ...init, signal: AbortSignal.timeout(20_000) });
    } catch (error) {
      if (attempt >= 4) {
        console.log(`FAIL  could not reach ${url} (${error instanceof Error ? error.message : "network error"})`);
        process.exit(1);
      }
      await new Promise((resolve) => setTimeout(resolve, attempt * 3000));
    }
  }
};

console.log(`Smoke test of ${base} (expecting ${expectEnv})\n`);

const readHealth = async () => {
  const response = await patient(`${base}/health`);
  const json = (await response.json().catch(() => ({}))) as { ok?: boolean; environment?: string; version?: string; tag?: string };
  return { health: response, body: json };
};
let { health, body } = await readHealth();
// A new deployment (or a rollback) takes a few seconds to reach every Cloudflare location,
// so when a version is expected, wait up to a minute for it before calling it a failure.
for (let waited = 0; expectVersion && body.version !== expectVersion && waited < 60; waited += 5) {
  console.log(`      still ${body.version ?? "unknown"}, waiting for the new deployment to arrive...`);
  await new Promise((resolve) => setTimeout(resolve, 5000));
  ({ health, body } = await readHealth());
}
check(health.status === 200 && body.ok === true, "/health answers", `status ${health.status}`);
check(body.environment === expectEnv, `it is the ${expectEnv} environment`, `says ${body.environment}`);
console.log(`      live version: ${body.version ?? "unknown"}${body.tag ? `, tag ${body.tag}` : ""}`);
if (expectVersion) check(body.version === expectVersion, "the live version is the one expected", `expected ${expectVersion}`);

const discovery = await patient(`${base}/.well-known/oauth-protected-resource/mcp`);
const meta = (await discovery.json().catch(() => ({}))) as { resource?: string; authorization_servers?: string[] };
check(meta.resource === `${base}/mcp`, "sign-in discovery names this server's own /mcp", `resource ${meta.resource}`);
check(meta.authorization_servers?.includes(base) === true, "this server is its own sign-in server");

const call = (token?: string) =>
  patient(`${base}/mcp`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": "2026-07-28",
      "mcp-method": "tools/list",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
  });
const noToken = await call();
check(noToken.status === 401 && /resource_metadata=/.test(noToken.headers.get("www-authenticate") ?? ""), "/mcp refuses a request with no token", `status ${noToken.status}`);
const forged = await call("not-a-real-token");
check(forged.status === 401, "/mcp refuses a made-up token", `status ${forged.status}`);

console.log(failed === 0 ? "\nSmoke test passed." : `\nSmoke test FAILED: ${failed} check(s).`);
process.exit(failed === 0 ? 0 : 1);
