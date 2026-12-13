// Step 17: runs the eval set against a real model.   npm run evals
//
// Part 1, CHOICE ONLY: reads the tools from the server's own tools/list, sends
// each of the 30 prompts to the Claude API with those definitions, and checks
// which tool and arguments the model picks. Nothing is run.
// Part 2, LIVE: a few read-only prompts with the server attached through the
// API's MCP connector, which really calls the tools.
//
// Two guards against changing data: the sign-in asks for the READ scope only,
// and the connector is given an allow-list of read-only tools.
//
// Money: every request's cost is added to evals/spend.json, across all runs,
// and the script stops before it could pass the budget (default $0.90).
//
// Step 18 adds two options for CI, which cannot sign in as a person:
//   --tools evals/tools.json   use the tool definitions saved by test/release.test.ts
//                              (the build under test) instead of asking a live server;
//                              choice part only, no sign-in
//   --min 28                   exit with an error if fewer prompts than this choose
//                              the right tool: the gate that blocks a release
//
// Options: --set dashboard   --part choice|live|both   --only 3,7   --model <id>   --url <server>   --tools <file>   --min <n>
// The API key comes from .dev.vars (ANTHROPIC_API_KEY) or `ant auth login`.
import Anthropic from "@anthropic-ai/sdk";
import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { CASES, TODAY as CASES_TODAY, type Case, type Widget } from "../evals/cases.ts";
import { DASHBOARD_CASES, DASHBOARD_TODAY } from "../evals/dashboard-cases.ts";
import { score, type Score, type ToolCall } from "../evals/score.ts";

const arg = (name: string) => {
  const at = process.argv.indexOf(`--${name}`);
  return at > 0 ? process.argv[at + 1] : undefined;
};
const TOOLS_FILE = arg("tools");
// Step 19: "--set dashboard" runs the 20 intent-to-screen prompts instead of the 30 release cases.
const DASHBOARD = arg("set") === "dashboard";
const TODAY = DASHBOARD ? DASHBOARD_TODAY : CASES_TODAY;
const MIN = arg("min") === undefined ? undefined : Number(arg("min"));
// No server address is written in this file (check-architecture.sh, rule 8): name the
// environment with --url, or the EVALS_URL setting.
const BASE = (arg("url") ?? process.env.EVALS_URL ?? (TOOLS_FILE ? "(tool definitions of the build under test)" : "")).replace(/\/(mcp)?$/, "");
if (!BASE) throw new Error("Say which server to test: --url https://<worker>.<subdomain>.workers.dev (or set EVALS_URL), or use --tools evals/tools.json.");
const MODEL = arg("model") ?? "claude-sonnet-5-5";
const PART = arg("part") ?? (TOOLS_FILE ? "choice" : "both");
if (TOOLS_FILE && PART !== "choice") throw new Error("--tools has no server to call, so it can only run --part choice.");
const ONLY = arg("only")?.split(",").map(Number);
const BUDGET = Math.min(Number(process.env.EVALS_BUDGET_USD ?? 0.9), 1);
const file = (name: string) => join(dirname(fileURLToPath(import.meta.url)), "..", "evals", name);

// ---- Money --------------------------------------------------------------------

// US dollars per million tokens: input, output, cache write, cache read.
const PRICES: Record<string, [number, number, number, number]> = {
  "claude-haiku-5-5": [0.1, 0.5, 0.125, 0.01],
  "claude-sonnet-5-5": [2, 10, 2.5, 0.1],
  "claude-opus-5-5": [4, 20, 5, 0.2],
};
const price = PRICES[MODEL];
if (!price) throw new Error(`No price for ${MODEL}, so its cost can't be limited. Use one of: ${Object.keys(PRICES).join(", ")}.`);

interface Spend { totalUsd: number; runs: { at: string; model: string; part: string; requests: number; usd: number }[] }
// On my laptop the ledger is evals/spend.json and counts every run ever made. CI sets
// EVALS_FRESH_LEDGER=1: its checkout is new each time and holds my laptop's total, so the
// cap there (EVALS_BUDGET_USD) is for that one run only.
const spend: Spend =
  process.env.EVALS_FRESH_LEDGER === "1"
    ? { totalUsd: 0, runs: [] }
    : await readFile(file("spend.json"), "utf8").then((t) => JSON.parse(t) as Spend, () => ({ totalUsd: 0, runs: [] }));
const thisRun = { at: new Date().toISOString(), model: MODEL, part: PART, requests: 0, usd: 0 };

interface Usage { input_tokens: number; output_tokens: number; cache_creation_input_tokens?: number | null; cache_read_input_tokens?: number | null }
async function paid(usage: Usage): Promise<void> {
  const [input, output, write, read] = price!;
  const usd = (usage.input_tokens * input + usage.output_tokens * output + (usage.cache_creation_input_tokens ?? 0) * write + (usage.cache_read_input_tokens ?? 0) * read) / 1_000_000;
  thisRun.requests++;
  thisRun.usd += usd;
  spend.totalUsd += usd;
  if (thisRun.requests === 1) spend.runs.push(thisRun);
  // Saved after every request, so a run that is stopped still counts.
  if (process.env.EVALS_FRESH_LEDGER !== "1") await writeFile(file("spend.json"), JSON.stringify(spend, null, 2) + "\n");
}
// Before each request: could it take us past the budget, in the worst case?
function mayAfford(inputTokens: number, maxOutput: number): void {
  const worst = (inputTokens * price![2] + maxOutput * price![1]) / 1_000_000;
  if (spend.totalUsd + worst > BUDGET) {
    throw new Error(`Stopped: $${spend.totalUsd.toFixed(3)} spent so far, and the next request could pass the $${BUDGET.toFixed(2)} budget.`);
  }
}

// ---- Signing in (OAuth with PKCE, in your browser) ---------------------------

const b64url = (data: Buffer) => data.toString("base64url");

async function signIn(): Promise<string> {
  const given = process.env.EVALS_ACCESS_TOKEN; // used when testing the script itself
  if (given) return given;
  let server!: Server;
  const code = new Promise<{ code: string; state: string }>((resolve, reject) => {
    server = createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (url.pathname !== "/callback") return void res.writeHead(404).end();
      res.writeHead(200, { "content-type": "text/plain" }).end("Signed in. You can close this tab and go back to the terminal.");
      const got = url.searchParams.get("code");
      if (got) resolve({ code: got, state: url.searchParams.get("state") ?? "" });
      else reject(new Error(`Sign-in was refused: ${url.searchParams.get("error") ?? "no code"}`));
    });
    setTimeout(() => reject(new Error("Nobody signed in within 5 minutes.")), 5 * 60_000).unref();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };
  const redirect = `http://127.0.0.1:${port}/callback`;

  const registered = await fetch(`${BASE}/api/auth/oauth2/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    // "native": a program on this computer, so it may use a 127.0.0.1 address.
    body: JSON.stringify({ client_name: "Step 17 evals", application_type: "native", redirect_uris: [redirect], token_endpoint_auth_method: "none", grant_types: ["authorization_code"], response_types: ["code"] }),
  });
  if (!registered.ok) throw new Error(`Could not register with ${BASE}: ${registered.status}`);
  const { client_id } = (await registered.json()) as { client_id: string };

  const verifier = b64url(randomBytes(32));
  const state = b64url(randomBytes(16));
  const authorize = `${BASE}/api/auth/oauth2/authorize?${new URLSearchParams({
    response_type: "code",
    client_id,
    redirect_uri: redirect,
    scope: "openid stockroom:read",
    state,
    code_challenge: b64url(createHash("sha256").update(verifier).digest()),
    code_challenge_method: "S256",
    resource: `${BASE}/mcp`,
  })}`;
  console.log(`\nSign in to give the evals READ access:\n${authorize}\n`);
  // No shell in between, so the & characters in the address reach the browser.
  if (process.platform === "win32") execFile("rundll32", ["url.dll,FileProtocolHandler", authorize]);

  try {
    const answer = await code;
    if (answer.state !== state) throw new Error("The sign-in answer does not belong to this run.");
    const token = await fetch(`${BASE}/api/auth/oauth2/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "authorization_code", code: answer.code, redirect_uri: redirect, client_id, code_verifier: verifier, resource: `${BASE}/mcp` }),
    });
    const body = (await token.json()) as { access_token?: string; error?: string };
    if (!body.access_token) throw new Error(`No token: ${body.error ?? token.status}`);
    return body.access_token; // kept in memory only, never written anywhere
  } finally {
    server.close();
  }
}

// ---- The server's tools ------------------------------------------------------

interface ServerTool {
  name: string;
  description?: string;
  inputSchema: Record<string, unknown>;
  annotations?: { readOnlyHint?: boolean };
  _meta?: { ui?: { resourceUri?: string } };
}

async function toolsOf(token: string): Promise<ServerTool[]> {
  const res = await fetch(`${BASE}/mcp`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2026-07-28", "mcp-method": "tools/list" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list",
      params: { _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientInfo": { name: "step-19-evals", version: "1.0.0" }, "io.modelcontextprotocol/clientCapabilities": {} } },
    }),
  });
  const text = await res.text();
  // The answer is plain JSON, or one event of a stream.
  const json = text.trimStart().startsWith("{") ? text : (text.split("\n").find((l) => l.startsWith("data:"))?.slice(5) ?? "");
  if (!res.ok || !json) throw new Error(`tools/list failed: ${res.status}`);
  return (JSON.parse(json) as { result: { tools: ServerTool[] } }).result.tools;
}

// The saved contract written by test/release.test.ts:
// [{ name, description, inputSchema, annotations, screen }].
async function toolsFromFile(path: string): Promise<ServerTool[]> {
  const saved = JSON.parse(await readFile(path, "utf8")) as { name: string; description: string; inputSchema: Record<string, unknown>; annotations: { readOnlyHint?: boolean }; screen: string | null }[];
  return saved.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema, annotations: t.annotations, _meta: t.screen ? { ui: { resourceUri: t.screen } } : undefined }));
}

// ---- The two evals -----------------------------------------------------------

// More retries than usual: a slow home connection must not end a half-paid run.
const client = new Anthropic({ maxRetries: 5, timeout: 90_000 });
const SYSTEM = `You are the assistant of a signed-in user of Stockroom, a company's sales system. Today is ${TODAY}.`;
// Low effort: picking a tool is a small job, and it keeps the cost down. No
// fallback model on purpose: the eval measures ONE model; a refusal is a fail.
const SETTINGS = { output_config: { effort: "low" as const } };

// A slow or dropping connection is waited out, so a run you have signed in for
// is not thrown away. A request that never arrived costs nothing.
async function patient<T>(send: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await send();
    } catch (error) {
      if (!(error instanceof Anthropic.APIConnectionError) || attempt >= 4) throw error;
      console.log(`  (could not reach the Claude API, trying again in ${attempt * 15} s)`);
      await new Promise((resolve) => setTimeout(resolve, attempt * 15_000));
    }
  }
}

interface Result extends Score {
  id: number;
  prompt: string;
  called: string;
  input: Record<string, unknown>;
  note?: string;
}

function result(test: Case, calls: ToolCall[], widgetOf: (tool: string) => Widget, note?: string): Result {
  const first = calls[0] ?? null;
  return { id: test.id, prompt: test.prompt, called: calls.map((c) => c.name).join(", ") || "(no tool)", input: first?.input ?? {}, ...score(test, first, widgetOf), ...(note ? { note } : {}) };
}

async function choice(test: Case, tools: Anthropic.Tool[], widgetOf: (tool: string) => Widget): Promise<Result> {
  mayAfford(16_000, 1500);
  const message = await patient(() => client.messages.create({
    model: MODEL,
    max_tokens: 1500,
    ...SETTINGS,
    system: SYSTEM,
    tools,
    messages: [{ role: "user", content: test.prompt }],
  }));
  await paid(message.usage);
  const calls = message.content.filter((b) => b.type === "tool_use").map((b) => ({ name: b.name, input: b.input as Record<string, unknown> }));
  return result(test, calls, widgetOf, message.stop_reason === "refusal" || message.stop_reason === "max_tokens" ? message.stop_reason : undefined);
}

async function live(test: Case, token: string, allowed: string[], widgetOf: (tool: string) => Widget): Promise<Result> {
  mayAfford(60_000, 2000);
  const message = await patient(() => client.beta.messages.create({
    model: MODEL,
    max_tokens: 2000,
    ...SETTINGS,
    betas: ["mcp-client-2025-11-20"],
    system: SYSTEM,
    mcp_servers: [{ type: "url", url: `${BASE}/mcp`, name: "stockroom", authorization_token: token }],
    tools: [
      {
        type: "mcp_toolset",
        mcp_server_name: "stockroom",
        default_config: { enabled: false },
        configs: Object.fromEntries(allowed.map((name) => [name, { enabled: true }])),
        cache_control: { type: "ephemeral" },
      },
    ],
    messages: [{ role: "user", content: test.prompt }],
  }));
  await paid(message.usage);
  const calls: ToolCall[] = [];
  let failed = 0;
  for (const block of message.content) {
    if (block.type === "mcp_tool_use") calls.push({ name: block.name, input: block.input as Record<string, unknown> });
    if (block.type === "mcp_tool_result" && block.is_error) failed++;
  }
  const scored = result(test, calls, widgetOf, failed ? `${failed} tool call(s) returned an error` : undefined);
  // The connector shows no screens: the widget is checked in the manual pass.
  return { ...scored, widget: true, pass: scored.tool && scored.args };
}

// ---- Run ----------------------------------------------------------------------

// Free, and before the sign-in: no point asking you to sign in if the Claude
// API cannot be reached or the key is wrong.
await patient(() => client.models.list({ limit: 1 }));
const token = TOOLS_FILE ? "" : await signIn();
const serverTools = TOOLS_FILE ? await toolsFromFile(TOOLS_FILE) : await toolsOf(token);
const screens = new Map(serverTools.map((t) => [t.name, (/\/([a-z-]+)\.html$/.exec(t._meta?.ui?.resourceUri ?? "")?.[1] ?? null) as Widget]));
const widgetOf = (tool: string) => screens.get(tool) ?? null;
const wanted = (DASHBOARD ? DASHBOARD_CASES : CASES).filter((c) => !ONLY || ONLY.includes(c.id));

const definitions: Anthropic.Tool[] = serverTools.map((t) => ({ name: t.name, description: t.description ?? "", input_schema: t.inputSchema as Anthropic.Tool.InputSchema }));
// One cache mark on the last tool: the definitions are then billed at a
// twentieth of the price for every prompt after the first.
definitions.at(-1)!.cache_control = { type: "ephemeral" };
const readOnly = serverTools.filter((t) => t.annotations?.readOnlyHint === true).map((t) => t.name);

const out: { choice?: Result[]; live?: Result[] } = {};
const line = (r: Result) => console.log(`${r.pass ? "PASS" : "FAIL"} ${String(r.id).padStart(2)}  ${r.called}  ${r.pass ? "" : JSON.stringify(r.input)} ${r.note ?? ""}`);
try {
  if (PART !== "live") {
    console.log(`\nChoice only: ${wanted.length} prompts, ${definitions.length} tools, ${MODEL}`);
    out.choice = [];
    for (const test of wanted) {
      const r = await choice(test, definitions, widgetOf);
      out.choice.push(r);
      line(r);
    }
  }
  if (PART !== "choice") {
    const subset = wanted.filter((c) => c.live);
    console.log(`\nLive through the MCP connector: ${subset.length} read-only prompts, ${readOnly.length} read-only tools allowed`);
    out.live = [];
    for (const test of subset) {
      const r = await live(test, token, readOnly, widgetOf);
      out.live.push(r);
      line(r);
    }
  }
} finally {
  // Written even when the budget stops the run: what ran is still evidence.
  const table = (rows: Result[], screensShown = true) =>
    `Passed **${rows.filter((r) => r.pass).length} of ${rows.length}**.\n\n| # | Prompt | Called | Tool | Args | Widget | Result |\n|---|---|---|---|---|---|---|\n` +
    rows.map((r) => `| ${r.id} | ${r.prompt} | ${r.called} | ${r.tool ? "ok" : "no"} | ${r.args ? "ok" : "no"} | ${!screensShown ? "not shown" : r.widget ? "ok" : "no"} | ${r.pass ? "pass" : "**fail**"}${r.note ? ` (${r.note})` : ""} |`).join("\n");
  const stamp = thisRun.at.replace(/[:.]/g, "-");
  if (out.choice?.length || out.live?.length) {
    const report =
      `# Eval run, ${thisRun.at.slice(0, 16).replace("T", " ")} UTC\n\nModel \`${MODEL}\`, effort low, server \`${BASE}/mcp\`. This run cost $${thisRun.usd.toFixed(3)} (all runs so far: $${spend.totalUsd.toFixed(3)}).\n` +
      (out.choice ? `\n## Choice only (nothing is run)\n\n${table(out.choice)}\n` : "") +
      (out.live ? `\n## Live, through the MCP connector (read-only tools, screens not shown)\n\n${table(out.live, false)}\n` : "");
    await writeFile(file(`results-${stamp}-${MODEL}.md`), report);
    console.log(`\nSaved evals/results-${stamp}-${MODEL}.md`);
  }
  console.log(`This run: $${thisRun.usd.toFixed(3)}. All runs: $${spend.totalUsd.toFixed(3)} of $${BUDGET.toFixed(2)}.`);
}

// The release gate (step 18): fewer right choices than --min stops the release.
if (MIN !== undefined) {
  const passed = (out.choice ?? []).filter((r) => r.pass).length;
  const ran = out.choice?.length ?? 0;
  console.log(`\nGate: ${passed} of ${ran} chose the right tool, at least ${MIN} needed.`);
  if (ran === 0 || passed < MIN) process.exit(1);
}
