import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

// MCP 2026-07-28 has no handshake: every request carries its own protocol
// version, client info and capabilities in `_meta`. We write that by hand here
// so you can see exactly what a client sends.
const VERSION = "2026-07-28";
const META = {
  "io.modelcontextprotocol/protocolVersion": VERSION,
  "io.modelcontextprotocol/clientInfo": { name: "step-01-test", version: "1.0.0" },
  "io.modelcontextprotocol/clientCapabilities": {},
};

interface ToolResult {
  isError?: boolean;
  content: { type: string; text: string }[];
  structuredContent?: Record<string, unknown>;
  tools?: { name: string; annotations?: Record<string, unknown> }[];
}

async function rpc(id: number, method: string, params: Record<string, unknown> = {}, name?: string) {
  const response = await exports.default.fetch("https://example.com/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": VERSION,
      "mcp-method": method,
      ...(name ? { "mcp-name": name } : {}),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params: { ...params, _meta: META } }),
  });
  expect(response.status).toBe(200);
  const body = (await response.json()) as { id: number; result: ToolResult };
  return body;
}

const callTool = (id: number, name: string, args: Record<string, unknown>) =>
  rpc(id, "tools/call", { name, arguments: args }, name);

describe("tools/list", () => {
  it("lists greet and get_time, both marked read-only", async () => {
    const { result } = await rpc(1, "tools/list");
    const names = result.tools?.map((tool) => tool.name).sort();
    expect(names).toEqual(["get_time", "greet"]);
    for (const tool of result.tools ?? []) expect(tool.annotations?.readOnlyHint).toBe(true);
  });
});

describe("greet", () => {
  it("greets by name", async () => {
    const { result } = await callTool(1, "greet", { name: "Ayesha" });
    expect(result.structuredContent?.greeting).toContain("Ayesha");
  });

  // The proof that the server keeps no state between requests: 20 requests at
  // the same time, each with its own name, and every answer has its own name.
  it("answers 20 concurrent requests, each with its own name", async () => {
    const names = Array.from({ length: 20 }, (_, i) => `Person${String(i).padStart(2, "0")}`);
    const replies = await Promise.all(names.map((name, i) => callTool(i + 1, "greet", { name })));
    replies.forEach((reply, i) => {
      expect(reply.id).toBe(i + 1);
      expect(reply.result.structuredContent?.greeting).toContain(names[i]);
      // No other person's name may appear in this answer.
      for (const other of names.filter((n) => n !== names[i]))
        expect(reply.result.content[0]?.text).not.toContain(other);
    });
  });

  it("rejects an empty name", async () => {
    const { result } = await callTool(1, "greet", { name: "   " });
    expect(result.isError).toBe(true);
  });
});

describe("get_time", () => {
  it("uses UTC when no timezone is given", async () => {
    const { result } = await callTool(1, "get_time", {});
    expect(result.structuredContent?.timezone).toBe("UTC");
    expect(result.structuredContent?.iso).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it("accepts an IANA timezone", async () => {
    const { result } = await callTool(1, "get_time", { timezone: "Asia/Karachi" });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent?.timezone).toBe("Asia/Karachi");
  });

  it("returns a recoverable error for a bad timezone", async () => {
    const { result } = await callTool(1, "get_time", { timezone: "Mars/Olympus" });
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("Asia/Karachi");
  });
});

describe("protocol and routing", () => {
  const post = (path: string, version: string) =>
    exports.default.fetch(`https://example.com${path}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": version,
        "mcp-method": "tools/list",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/list",
        params: { _meta: { ...META, "io.modelcontextprotocol/protocolVersion": version } },
      }),
    });

  it("refuses a protocol version it does not support, and says which it supports", async () => {
    const response = await post("/mcp", "1999-01-01");
    expect(response.status).toBe(400);
    const body = (await response.json()) as { error: { code: number; data: { supported: string[] } } };
    expect(body.error.code).toBe(-32022);
    expect(body.error.data.supported).toContain(VERSION);
  });

  it("does not serve MCP on any other path", async () => {
    const response = await post("/not-mcp", VERSION);
    expect(response.status).toBe(404);
  });

  it("keeps no state: the same call twice gives the same answer", async () => {
    const first = await callTool(1, "greet", { name: "Zara" });
    const second = await callTool(2, "greet", { name: "Zara" });
    expect(second.result.structuredContent).toEqual(first.result.structuredContent);
  });
});
