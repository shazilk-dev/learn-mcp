// Step 17: what the server records about itself. One line per request and per
// tool call, as data; never arguments, results, tokens or personal data; and
// every tool call and its database transaction show up as spans in a trace.
// (Phase 5 adds: the trace travels into the purchase-order Workflow.)
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { errorType, useTracer, type SpanAttributes, type TraceCarrier } from "../src/observe";
import { fake } from "./fake-db";
import { ALL_SCOPES, signUpAndConnect } from "./oauth";
import { fetchWorker } from "./worker";

const VERSION = "2026-07-28";
const EMAIL = "watched@example.com";
let admin = "";
let reader = ""; // same sign-up flow, but the app was only allowed to read
let logs: string[] = [];

beforeAll(async () => {
  admin = (await signUpAndConnect(EMAIL, "Watched Person", ALL_SCOPES)).token;
  reader = (await signUpAndConnect("reader@example.com", "Reader", "openid offline_access stockroom:read")).token;
});
beforeEach(() => {
  fake.reset();
  logs = [];
  vi.spyOn(console, "log").mockImplementation((line: unknown) => void logs.push(String(line)));
});
afterEach(() => vi.restoreAllMocks());

async function call(token: string, name: string, args: Record<string, unknown> = {}) {
  const res = await fetchWorker("https://example.com/mcp", {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": VERSION,
      "mcp-method": "tools/call",
      "mcp-name": name,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name,
        arguments: args,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": VERSION,
          "io.modelcontextprotocol/clientInfo": { name: "observability-test", version: "1.0.0" },
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    }),
  });
  await res.text();
  return res.status;
}
const lines = (event: string) => logs.filter((l) => l.startsWith(`{"event":"${event}"`)).map((l) => JSON.parse(l) as Record<string, unknown>);

describe("exactly one line per request", () => {
  it("says who called what, for which company, how it ended and how long it took", async () => {
    await call(admin, "get_company_settings");
    expect(logs).toHaveLength(1);
    const [tool] = lines("tool_call");
    expect(tool).toMatchObject({ tool: "get_company_settings", outcome: "ok", db: "shared" });
    expect(tool!.userId).toBeTruthy();
    expect(tool!.requestId).toBeTruthy();
    expect(String(tool!.tenant)).toMatch(/^org:/);
    expect(typeof tool!.ms).toBe("number");
  });

  it("logs a request that runs no tool as an mcp_request line", async () => {
    await call(admin, "no_such_tool");
    expect(lines("tool_call")).toEqual([]);
    expect(lines("mcp_request")[0]).toMatchObject({ method: "tools/call", name: "no_such_tool", status: 200 });
  });

  it("records a database failure as an error, with its kind and not its message", async () => {
    fake.settings = () => {
      throw Object.assign(new Error("Key (email)=(private@example.com) already exists"), { code: "23505" });
    };
    await call(admin, "get_company_settings");
    expect(lines("tool_call")[0]).toMatchObject({ outcome: "error", errorType: "db_unavailable" });
    expect(fake.audit[0]).toMatchObject({ action: "get_company_settings", outcome: "error" });
    expect(logs.join("\n")).not.toContain("private@example.com");
  });

  it("never writes arguments, results, emails or tokens", async () => {
    await call(admin, "invite_member", { email: "very-secret-invitee@example.com", role: "member" });
    expect(lines("tool_call")).toHaveLength(1);
    const everything = logs.join("\n");
    for (const secret of ["very-secret-invitee@example.com", EMAIL, "Watched Person", admin]) expect(everything).not.toContain(secret);
  });

  it("records a call refused for its scope, which never reaches the tool", async () => {
    const status = await call(reader, "invite_member", { email: "someone@example.com", role: "member" });
    expect(status).toBe(403);
    expect(lines("mcp_request")[0]).toMatchObject({ method: "tools/call", name: "invite_member", status: 403 });
    expect(lines("tool_call")).toEqual([]);
  });

  it("takes only a code or a class name from an error", () => {
    expect(errorType(Object.assign(new Error("secret"), { code: "57014" }))).toBe("57014");
    expect(errorType(new TypeError("secret"))).toBe("TypeError");
    expect(errorType("secret text thrown as it is")).toBe("unknown");
    expect(errorType({ name: "a name with spaces and secrets" })).toBe("unknown");
  });
});

// Last in the file on purpose: it replaces the tracer for the rest of the file.
describe("every tool call is a trace", () => {
  const trace: TraceCarrier = { traceId: "a".repeat(32), spanId: "b".repeat(16) };
  const spans: { name: string; attributes: SpanAttributes; link?: TraceCarrier }[] = [];
  beforeEach(() => {
    spans.length = 0;
    useTracer({
      span: (name, attributes, link, work) => {
        spans.push({ name, attributes, link });
        return work();
      },
      carrier: () => trace,
    });
  });

  it("has a span for the tool and one for its database transaction, with ids and no data", async () => {
    await call(admin, "get_company_settings");
    const tool = spans.find((x) => x.name === "tool get_company_settings");
    expect(tool?.attributes).toMatchObject({ tool: "get_company_settings" });
    expect(spans.some((x) => x.name === "db.transaction")).toBe(true);
    expect(JSON.stringify(spans)).not.toContain(EMAIL);
  });
});
