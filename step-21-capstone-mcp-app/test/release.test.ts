// Step 18: two checks that guard a RELEASE.
//
// 1. /health says which environment and which Worker version is answering, and
//    nothing else (no company, no user, no setting). The smoke test reads it after
//    every deploy and every rollback.
// 2. The tool contract: every tool's name, description, input schema and
//    annotations are saved in evals/tools.json, and this test fails if the real
//    tools/list is different. A changed tool is a change clients can feel (saved
//    prompts, other people's code), so it must be a visible, reviewed change in the
//    diff, never an accident. The same file is what CI's tool-choice eval reads,
//    because CI cannot sign in as a person to ask a live server.
//    After an INTENDED change:  npx vitest run test/release.test.ts -u
import { describe, expect, it } from "vitest";
import { signUpAndConnect } from "./oauth";
import { fetchWorker } from "./worker";

const VERSION = "2026-07-28";

describe("release checks", () => {
  it("/health needs no sign-in and tells only the environment and the version", async () => {
    const res = await fetchWorker("https://example.com/health", {});
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.ok).toBe(true);
    expect(body.environment).toBe("production"); // the default mode
    // Nothing that belongs to a company or a person can be in this answer.
    expect(Object.keys(body).sort().every((k) => ["ok", "environment", "version", "tag"].includes(k))).toBe(true);
  });

  it("the tools the server offers are exactly the ones saved in evals/tools.json", async () => {
    const { token } = await signUpAndConnect("release@example.com", "Release Check");
    const res = await fetchWorker("https://example.com/mcp", {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": VERSION,
        "mcp-method": "tools/list",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/list",
        params: { _meta: { "io.modelcontextprotocol/protocolVersion": VERSION, "io.modelcontextprotocol/clientInfo": { name: "step-21-release-test", version: "1.0.0" }, "io.modelcontextprotocol/clientCapabilities": {} } },
      }),
    });
    expect(res.status).toBe(200);
    const { result } = (await res.json()) as {
      result: { tools: { name: string; description?: string; inputSchema: unknown; annotations?: unknown; _meta?: { ui?: { resourceUri?: string } } }[] };
    };
    const contract = result.tools
      .map((t) => ({ name: t.name, description: t.description ?? "", inputSchema: t.inputSchema, annotations: t.annotations ?? {}, screen: t._meta?.ui?.resourceUri ?? null }))
      .sort((a, b) => a.name.localeCompare(b.name));
    expect(contract.length).toBeGreaterThanOrEqual(6);
    await expect(JSON.stringify(contract, null, 2) + "\n").toMatchFileSnapshot("../evals/tools.json");
  });
});
