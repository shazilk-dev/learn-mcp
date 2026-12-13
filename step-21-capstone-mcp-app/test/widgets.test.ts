/// <reference types="vite/client" />
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { fake } from "./fake-db";
import { fetchWorker } from "./worker";
import { signUpAndConnect } from "./oauth";
import { barShares, compact, monthLabel, money, parseQuantity } from "../widgets/src/shared/format";

// The screens (MCP Apps widgets). Phase 1 has no screens yet: these tests check
// the widget library's rules and helpers. Phase 4 adds back the server's
// promises for the four inventory screens: which tool shows which screen, and
// what the screen resources contain. How the pages look and behave
// in a host is checked with the preview page (see NOTES.md) and in the real clients.

const VERSION = "2026-07-28";
const META = {
  "io.modelcontextprotocol/protocolVersion": VERSION,
  "io.modelcontextprotocol/clientInfo": { name: "step-21-widgets-test", version: "1.0.0" },
  "io.modelcontextprotocol/clientCapabilities": {},
};

interface Rpc {
  result: {
    tools?: { name: string; description?: string; annotations?: Record<string, unknown>; _meta?: { ui?: { resourceUri?: string } } }[];
    resources?: { uri: string; mimeType?: string; _meta?: Record<string, unknown> }[];
    contents?: { uri: string; mimeType?: string; text?: string }[];
    content?: { type: string; text: string }[];
    structuredContent?: Record<string, unknown>;
    isError?: boolean;
  };
}

let tokenA = "";
beforeAll(async () => {
  tokenA = (await signUpAndConnect("owner@example.com", "Owner")).token;
});
beforeEach(() => fake.reset());

async function rpc(method: string, params: Record<string, unknown> = {}, name?: string, token = tokenA): Promise<Rpc> {
  const response = await fetchWorker("https://example.com/mcp", {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": VERSION,
      "mcp-method": method,
      ...(name ? { "mcp-name": name } : {}),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: { ...params, _meta: META } }),
  });
  expect(response.status).toBe(200);
  return (await response.json()) as Rpc;
}

describe("tools and their screens", () => {
  it("no tool points to a screen yet (Phase 4 adds the four screens and their ui:// resources)", async () => {
    const tools = (await rpc("tools/list")).result.tools ?? [];
    expect(tools.length).toBeGreaterThan(0);
    expect(tools.filter((t) => t._meta?.ui?.resourceUri)).toEqual([]);
  });
});

// ---- the widgets' source and small helpers -----------------------------------

const sources = import.meta.glob("../widgets/src/**/*.{ts,tsx}", { query: "?raw", import: "default", eager: true }) as Record<string, string>;

describe("widget source rules", () => {
  it("finds the widget files", () => {
    expect(Object.keys(sources).length).toBeGreaterThanOrEqual(5);
  });

  it("never renders text as HTML (customer and product names are data, not markup)", () => {
    for (const [file, code] of Object.entries(sources)) {
      expect(code, file).not.toMatch(/dangerouslySetInnerHTML|innerHTML|outerHTML|insertAdjacentHTML|document\.write|\beval\(/);
    }
  });

  it("uses no <form>: a host sandbox can block native form submission, so the widget would do nothing", () => {
    for (const [file, code] of Object.entries(sources)) {
      // Comments may mention the word; only real code counts.
      expect(code.replace(/\/\/.*$/gm, ""), file).not.toMatch(/<form|onSubmit|type="submit"/);
    }
  });

  it("uses only the standard MCP Apps APIs, and never sends a company or user id", () => {
    for (const [file, code] of Object.entries(sources)) {
      expect(code, file).not.toMatch(/window\.openai|openai\//);
      expect(code, file).not.toMatch(/org_?id|orgId|user_?id|userId|tenant/i);
      expect(code, file).not.toMatch(/\bfetch\(|XMLHttpRequest|WebSocket/);
    }
  });
});

describe("widget helpers", () => {
  it("formats money in the company's currency and survives an unknown code", () => {
    expect(money(12500, "PKR")).toContain("12,500");
    expect(money(12500, "NOT-A-CODE")).toBe("NOT-A-CODE 12,500");
  });

  it("scales bars to the biggest value and never divides by zero", () => {
    expect(barShares([50, 100, 25])).toEqual([0.5, 1, 0.25]);
    expect(barShares([0, 0])).toEqual([0, 0]);
    expect(barShares([-5, Number.NaN, 10])).toEqual([0, 0, 1]);
    expect(barShares([])).toEqual([]);
  });

  it("shortens big numbers for chart labels", () => {
    expect(compact(950)).toBe("950");
    expect(compact(1_200_000)).toBe("1.2M");
  });

  it("accepts only the quantities create_order accepts", () => {
    expect(parseQuantity("1")).toBe(1);
    expect(parseQuantity(" 10000 ")).toBe(10_000);
    for (const bad of ["0", "10001", "-3", "1.5", "abc", "", "1e3"]) expect(parseQuantity(bad), bad).toBeNull();
  });
});

describe("month labels", () => {
  it("shortens YYYY-MM and leaves other text alone", () => {
    expect(monthLabel("2026-03")).toBe("Mar 26");
    expect(monthLabel("2026-13")).toBe("2026-13");
    expect(monthLabel("Everything else")).toBe("Everything else");
  });
});
