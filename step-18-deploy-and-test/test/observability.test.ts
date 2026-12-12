// Step 17: what the server records about itself. One line per request and per
// tool call, as data; never arguments, results, tokens or personal data; and
// the trace of a request travels with the work it leaves for later.
import { createExecutionContext, createMessageBatch } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { consumeImports } from "../src/import-consumer";
import { importMessage, type ImportMessage } from "../src/import-rules";
import { errorType, useTracer, type SpanAttributes, type TraceCarrier } from "../src/observe";
import { fake, fakeDatabases } from "./fake-db";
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
    await call(admin, "describe_schema");
    expect(logs).toHaveLength(1);
    const [tool] = lines("tool_call");
    expect(tool).toMatchObject({ tool: "describe_schema", outcome: "ok", db: "shared" });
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
    fake.respond = () => {
      throw Object.assign(new Error("Key (email)=(private@example.com) already exists"), { code: "23505" });
    };
    await call(admin, "get_order", { order_number: "SO-0042" });
    expect(lines("tool_call")[0]).toMatchObject({ outcome: "error", errorType: "db_unavailable" });
    expect(fake.audit[0]).toMatchObject({ action: "get_order", outcome: "error" });
    expect(logs.join("\n")).not.toContain("private@example.com");
  });

  it("records a clear 'no' as refused, not as an error", async () => {
    await call(admin, "get_order", { order_number: "SO-0042" });
    expect(lines("tool_call")[0]).toMatchObject({ outcome: "refused", errorType: "ToolProblem" });
  });

  it("never writes arguments, results, emails or tokens", async () => {
    fake.respond = (sql) => (sql.includes("FROM customers") ? [{ id: 1, name: "Confidential Customer", email: "cc@example.com", city: "Lahore" }] : []);
    await call(admin, "find_customers_and_products", { text: "very-secret-search" });
    expect(lines("tool_call")).toHaveLength(1);
    const everything = logs.join("\n");
    for (const secret of ["very-secret-search", "Confidential Customer", "cc@example.com", EMAIL, "Watched Person", admin]) expect(everything).not.toContain(secret);
  });

  it("records a call refused for its scope, which never reaches the tool", async () => {
    const status = await call(reader, "create_order", { customer_id: 1, lines: [{ product_id: 1, quantity: 1 }] });
    expect(status).toBe(403);
    expect(lines("mcp_request")[0]).toMatchObject({ method: "tools/call", name: "create_order", status: 403 });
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
describe("the trace travels with background work", () => {
  const trace: TraceCarrier = { traceId: "a".repeat(32), spanId: "b".repeat(16) };
  const spans: { name: string; attributes: SpanAttributes; link?: TraceCarrier }[] = [];
  const record = (carrier: TraceCarrier | undefined) =>
    useTracer({
      span: (name, attributes, link, work) => {
        spans.push({ name, attributes, link });
        return work();
      },
      carrier: () => carrier,
    });
  beforeEach(() => {
    spans.length = 0;
    record(trace);
  });

  const csv = "customer,product,quantity,order_date\nC,P,1,2026-01-05";

  it("goes into the import messages, and the consumer's span links back to it", async () => {
    await call(admin, "bulk_import_orders", { csv });
    const body = fake.sent[0] as ImportMessage;
    expect(body.trace).toEqual(trace);
    const batch = createMessageBatch("learn-mcp-step-18-order-imports", [{ id: "m1", timestamp: new Date(), attempts: 1, body }]);
    createExecutionContext();
    await consumeImports(batch, env as unknown as Env, fakeDatabases);
    expect(spans.find((s) => s.name === "queue.consume order-imports")?.link).toEqual(trace);
    expect(spans.some((s) => s.name === "queue.send order-imports")).toBe(true);
  });

  it("goes into the Workflow's parameters and the events wake-up", async () => {
    await call(admin, "start_sales_report", { year: 2025 });
    expect((fake.runs[0]!.params as { trace?: TraceCarrier }).trace).toEqual(trace);
    fake.respond = (sql) => {
      if (sql.includes("FROM customers WHERE")) return [{ id: 1, name: "C" }];
      if (sql.includes("SELECT product_id::int AS id, name FROM products")) return [{ id: 2, name: "P" }];
      if (sql.includes("RETURNING next_no")) return [{ n: 1 }];
      if (sql.includes("INSERT INTO order_items")) return [{ line_no: 1, product_id: 2, quantity: 3, unit_price: 1 }];
      return [];
    };
    await call(admin, "create_order", { customer_id: 1, lines: [{ product_id: 2, quantity: 3 }] });
    expect((fake.wakes[0] as { trace?: TraceCarrier }).trace).toEqual(trace);
    expect(spans.some((s) => s.name === "db.transaction")).toBe(true);
    expect(spans.some((s) => s.name === "tool create_order")).toBe(true);
  });

  it("is left out when the request is not being traced, and a bad one is refused", async () => {
    record(undefined);
    await call(admin, "bulk_import_orders", { csv: `${csv}\nC,P,2,2026-01-06` });
    expect(fake.sent[0]).not.toHaveProperty("trace");
    const message = { envelope: { orgId: "o", userId: "u", requestId: "r" }, importId: "i", rows: [{ n: 1, customer: "C", product: "P", quantity: "1", order_date: "2026-01-05", unit_price: "" }] };
    expect(importMessage.safeParse(message).success).toBe(true);
    expect(importMessage.safeParse({ ...message, trace: { traceId: "not-a-trace", spanId: "x" } }).success).toBe(false);
  });
});
