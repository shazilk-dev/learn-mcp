/// <reference types="vite/client" />
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { fake } from "./fake-db";
import { fetchWorker } from "./worker";
import { signUpAndConnect } from "./oauth";
import { barShares, compact, monthLabel, money, parseQuantity } from "../widgets/src/shared/format";

// STEP 09: the screens (MCP Apps widgets). These tests check what the SERVER
// promises: which tool shows which screen, what the screen resources contain,
// and that the order form's opener creates nothing. How the pages look and behave
// in a host is checked with the preview page (see NOTES.md) and in the real clients.

const VERSION = "2026-07-28";
const META = {
  "io.modelcontextprotocol/protocolVersion": VERSION,
  "io.modelcontextprotocol/clientInfo": { name: "step-11-widgets-test", version: "1.0.0" },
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
let tokenB = "";
beforeAll(async () => {
  tokenA = (await signUpAndConnect("owner@example.com", "Owner")).token;
  tokenB = (await signUpAndConnect("other@example.com", "Other")).token;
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

// Which tool opens which screen. Step 14's report screen is opened by two
// tools: the task-based start tool and the status tool.
const TOOL_SCREENS = {
  list_orders: "ui://stockroom/orders-table.html",
  get_sales_summary: "ui://stockroom/sales-chart.html",
  open_order_form: "ui://stockroom/order-form.html",
  generate_sales_report: "ui://stockroom/task-status.html",
  get_report_status: "ui://stockroom/task-status.html",
  show_dashboard: "ui://stockroom/dashboard.html",
  get_my_plan: "ui://stockroom/my-plan.html",
} as const;
const SCREENS = Object.fromEntries([...new Set(Object.values(TOOL_SCREENS))].map((uri) => [uri, uri]));
const MCP_APP_MIME = "text/html;profile=mcp-app";

describe("tools and their screens", () => {
  it("links exactly the seven screen tools to their ui:// resources", async () => {
    const { result } = await rpc("tools/list");
    for (const tool of result.tools ?? []) {
      const expected = TOOL_SCREENS[tool.name as keyof typeof TOOL_SCREENS];
      expect(tool._meta?.ui?.resourceUri, tool.name).toBe(expected);
    }
  });

  it("tells the model which question each screen answers, and keeps a text answer behind it", async () => {
    const { result } = await rpc("tools/list");
    const by = Object.fromEntries((result.tools ?? []).map((t) => [t.name, t.description ?? ""]));
    expect(by.list_orders).toMatch(/ORDERS TABLE/);
    expect(by.get_sales_summary).toMatch(/SALES CHART/);
    expect(by.open_order_form).toMatch(/FORM/);
    expect(by.show_dashboard).toMatch(/DASHBOARD/);
    // Clients with no screens must be told what to do instead.
    expect(by.list_orders).toMatch(/Elsewhere the same data comes back as text/);
    expect(by.open_order_form).toMatch(/create_order/);
  });
});

describe("the screen resources", () => {
  it("lists the six screens with the MCP Apps media type", async () => {
    const { result } = await rpc("resources/list");
    const screens = (result.resources ?? []).filter((r) => r.uri.startsWith("ui://"));
    expect(screens.map((r) => r.uri).sort()).toEqual(Object.values(SCREENS).sort());
    for (const r of screens) expect(r.mimeType, r.uri).toBe(MCP_APP_MIME);
  });

  it("serves self-contained HTML that loads nothing from outside", async () => {
    for (const uri of Object.values(SCREENS)) {
      const { result } = await rpc("resources/read", { uri }, uri);
      const page = result.contents?.[0];
      expect(page?.mimeType, uri).toBe(MCP_APP_MIME);
      const html = page?.text ?? "";
      expect(html, uri).toContain('<div id="root">');
      // Hosts block outside scripts and styles; a page that needs one shows up blank.
      expect(html, uri).not.toMatch(/<script[^>]+src=["']?https?:/i);
      expect(html, uri).not.toMatch(/<link[^>]+href=["']?https?:/i);
      // Small enough to send on every first render of a chat.
      expect(html.length, uri).toBeLessThan(700_000);
    }
  });

  it("serves the same page to every company: it holds no company data", async () => {
    for (const uri of Object.values(SCREENS)) {
      const a = await rpc("resources/read", { uri }, uri, tokenA);
      const b = await rpc("resources/read", { uri }, uri, tokenB);
      expect(a.result.contents?.[0]?.text).toBe(b.result.contents?.[0]?.text);
    }
    // And reading a page touches no company data at all.
    expect(fake.toolQueries()).toHaveLength(0);
  });
});

describe("open_order_form", () => {
  it("is read-only, creates nothing and says so", async () => {
    const { result } = await rpc("tools/call", { name: "open_order_form", arguments: {} }, "open_order_form");
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toEqual({ form: "order" });
    expect(result.content?.[0]?.text).toMatch(/Nothing has been created/);
    expect(fake.toolQueries()).toHaveLength(0);
  });
});

// ---- the widgets' source and small helpers -----------------------------------

const sources = import.meta.glob("../widgets/src/**/*.{ts,tsx}", { query: "?raw", import: "default", eager: true }) as Record<string, string>;

describe("widget source rules", () => {
  it("finds the widget files", () => {
    expect(Object.keys(sources).length).toBeGreaterThanOrEqual(7);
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
