/// <reference types="vite/client" />
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { fake } from "./fake-db";
import { useFakeShop } from "./fake-shop";
import { fetchWorker } from "./worker";
import { signUpAndConnect } from "./oauth";
import { dashboardOut, reorderOut, showStockOut } from "../src/stock-tools";
import { orderOut } from "../src/order-tools";
import { confirmationOutput } from "../src/confirm";
import { barShares, compact, count, daysLeft, isWhatsAppLink, MAX_QTY, orderStatusLabel, parseQuantity, rs, shortDate } from "../widgets/src/shared/format";
import { isAdded, isDashboard, isOrder, isOrderOrAsk, isReorder, isStock } from "../widgets/src/shared/types";
import * as fx from "../widgets/preview/fixtures";

// The screens (MCP Apps widgets): which tool shows which screen, what the
// screen resources contain, how big pages and results may get, and that the
// widgets read exactly the shapes the server sends. How the pages look and
// behave in a host is checked with the preview page (npm run preview:widgets)
// and in the real clients (PLAN.md Phase 8).

const VERSION = "2026-07-28";
const META = {
  "io.modelcontextprotocol/protocolVersion": VERSION,
  "io.modelcontextprotocol/clientInfo": { name: "step-21-widgets-test", version: "1.0.0" },
  "io.modelcontextprotocol/clientCapabilities": {},
};

interface Rpc {
  result: {
    tools?: { name: string; description?: string; annotations?: Record<string, unknown>; _meta?: { ui?: { resourceUri?: string }; "ui/resourceUri"?: string } }[];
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
  tokenB = (await signUpAndConnect("other-shop@example.com", "Other Shop")).token;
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
const callTool = (name: string, args: Record<string, unknown> = {}) => rpc("tools/call", { name, arguments: args }, name);

// Which tool opens which screen (PLAN.md 2.5). Every other tool has none.
const STOCK = "ui://stockroom-inventory/stock-table.html";
const REORDER = "ui://stockroom-inventory/reorder-form.html";
const ORDER = "ui://stockroom-inventory/order-card.html";
const DASHBOARD = "ui://stockroom-inventory/dashboard.html";
const TOOL_SCREENS: Record<string, string> = {
  show_stock: STOCK,
  suggest_reorder: REORDER,
  get_purchase_order: ORDER,
  update_order_line: ORDER,
  submit_order: ORDER,
  approve_order: ORDER,
  reject_order: ORDER,
  cancel_order: ORDER,
  record_delivery: ORDER,
  show_dashboard: DASHBOARD,
};
const SCREENS = [STOCK, REORDER, ORDER, DASHBOARD];
const MCP_APP_MIME = "text/html;profile=mcp-app";

describe("tools and their screens", () => {
  it("links exactly the screen tools to their ui:// resources (both the standard key and the older one)", async () => {
    const tools = (await rpc("tools/list")).result.tools ?? [];
    expect(tools.length).toBe(27);
    for (const tool of tools) {
      expect(tool._meta?.ui?.resourceUri, tool.name).toBe(TOOL_SCREENS[tool.name]);
      expect(tool._meta?.["ui/resourceUri"], tool.name).toBe(TOOL_SCREENS[tool.name]);
    }
  });

  it("tells the model which question each screen answers (English and Roman Urdu), and keeps a text answer behind it", async () => {
    const tools = (await rpc("tools/list")).result.tools ?? [];
    const by = Object.fromEntries(tools.map((t) => [t.name, t.description ?? ""]));
    expect(by.show_stock).toMatch(/STOCK TABLE/);
    expect(by.show_stock).toMatch(/kya khatam ho raha hai/);
    expect(by.suggest_reorder).toMatch(/REORDER FORM/);
    expect(by.suggest_reorder).toMatch(/kya mangwana hai/);
    expect(by.get_purchase_order).toMatch(/ORDER CARD/);
    expect(by.show_dashboard).toMatch(/DASHBOARD/);
    expect(by.show_dashboard).toMatch(/dukaan kaisi chal rahi hai/);
    // Clients with no screens must still get the data.
    for (const name of ["show_stock", "get_purchase_order", "show_dashboard"]) expect(by[name], name).toMatch(/elsewhere the same .* comes? back as text/i);
    expect(by.suggest_reorder).toMatch(/Without the screen/);
  });

  it("the server's instructions map intent to the four screens", async () => {
    const r = await fetchWorker("https://example.com/mcp", {
      method: "POST",
      headers: {
        authorization: `Bearer ${tokenA}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": VERSION,
        "mcp-method": "server/discover",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "server/discover", params: { _meta: META } }),
    });
    expect(r.status).toBe(200);
    const body = (await r.json()) as { result?: { instructions?: string } };
    const instructions = body.result?.instructions ?? "";
    expect(instructions).toMatch(/Pick the screen/);
    for (const tool of ["show_stock", "suggest_reorder", "get_purchase_order", "show_dashboard"]) expect(instructions).toContain(tool);
  });
});

describe("the screen resources", () => {
  it("lists the four screens with the MCP Apps media type", async () => {
    const screens = ((await rpc("resources/list")).result.resources ?? []).filter((r) => r.uri.startsWith("ui://"));
    expect(screens.map((r) => r.uri).sort()).toEqual([...SCREENS].sort());
    for (const r of screens) expect(r.mimeType, r.uri).toBe(MCP_APP_MIME);
  });

  it("serves self-contained HTML that loads nothing from outside, under the size budget", async () => {
    for (const uri of SCREENS) {
      const page = (await rpc("resources/read", { uri }, uri)).result.contents?.[0];
      expect(page?.mimeType, uri).toBe(MCP_APP_MIME);
      const html = page?.text ?? "";
      expect(html, uri).toContain('<div id="root">');
      // Hosts block outside scripts and styles; a page that needs one shows up blank.
      expect(html, uri).not.toMatch(/<script[^>]+src=["']?https?:/i);
      expect(html, uri).not.toMatch(/<link[^>]+href=["']?https?:/i);
      // A page is sent on the first render of a chat (and over a phone's data): keep it small.
      expect(html.length, uri).toBeGreaterThan(10_000);
      expect(html.length, uri).toBeLessThan(600_000);
    }
  });

  it("serves the same page to every company, and reading it touches no company data", async () => {
    for (const uri of SCREENS) {
      const a = await rpc("resources/read", { uri }, uri, tokenA);
      const b = await rpc("resources/read", { uri }, uri, tokenB);
      expect(a.result.contents?.[0]?.text).toBe(b.result.contents?.[0]?.text);
    }
    expect(fake.toolQueries()).toHaveLength(0);
  });
});

// The widgets are their own bundle with no Zod, so their types are written by
// hand. These tests keep the two sides together.
describe("the widgets read what the server sends", () => {
  it("every preview sample passes the server's own output schema", () => {
    for (const [name, s] of Object.entries(fx.stock)) expect(showStockOut.safeParse(s).success, `stock.${name}`).toBe(true);
    for (const [name, s] of Object.entries(fx.reorder)) expect(reorderOut.safeParse(s).success, `reorder.${name}`).toBe(true);
    for (const [name, s] of Object.entries(fx.dashboard)) expect(dashboardOut.safeParse(s).success, `dashboard.${name}`).toBe(true);
    // record_delivery adds shortage_claim; the rest is the order.
    for (const [name, s] of Object.entries(fx.orders)) expect(orderOut.safeParse(s).success, `orders.${name}`).toBe(true);
    expect(confirmationOutput.safeParse(fx.needsConfirmation).success).toBe(true);
  });

  it("the widgets' checks accept the samples and refuse the wrong screen's data", () => {
    expect(isStock(fx.stock.normal)).toBe(true);
    expect(isReorder(fx.reorder.normal)).toBe(true);
    expect(isAdded(fx.added)).toBe(true);
    expect(isDashboard(fx.dashboard.empty)).toBe(true);
    expect(isOrder(fx.orders.manager)).toBe(true);
    expect(isOrderOrAsk(fx.needsConfirmation)).toBe(true);
    // A screen given another tool's result shows the text instead of drawing nonsense.
    expect(isStock(fx.dashboard.normal)).toBe(false);
    expect(isOrder(fx.needsConfirmation)).toBe(false);
    expect(isOrderOrAsk(fx.stock.normal)).toBe(false);
    for (const bad of [null, undefined, "text", 3, []]) expect(isOrderOrAsk(bad) || isStock(bad) || isDashboard(bad) || isReorder(bad)).toBe(false);
  });

  it("the real tools' answers pass the widgets' checks (through the Worker, fake shop)", async () => {
    useFakeShop({ status: "submitted" });
    const stock = await callTool("show_stock", { filter: "all" });
    expect(stock.result.isError, JSON.stringify(stock.result.content)).toBeFalsy();
    expect(isStock(stock.result.structuredContent)).toBe(true);
    const reorder = await callTool("suggest_reorder");
    expect(isReorder(reorder.result.structuredContent)).toBe(true);
    const dash = await callTool("show_dashboard");
    expect(isDashboard(dash.result.structuredContent)).toBe(true);
    const order = await callTool("get_purchase_order", { po_number: "PO-0012" });
    expect(isOrder(order.result.structuredContent)).toBe(true);
    // The owner may approve this order, so the card will show the button.
    expect((order.result.structuredContent as { you_can: { approve: boolean } }).you_can.approve).toBe(true);
    // approve_order with no confirmation form answers the step the card can finish.
    const ask = await callTool("approve_order", { po_number: "PO-0012" });
    expect(isOrderOrAsk(ask.result.structuredContent)).toBe(true);
    expect(ask.result.structuredContent?.status).toBe("needs_confirmation");
  });
});

describe("payload size", () => {
  // The biggest answers a screen can get: a full page of stock (100 rows) and an
  // order with the most lines a batch allows (100). Both must stay small for
  // the model's context and a phone's connection.
  it("a full page of stock and a 100-line order stay under 40 KB each", () => {
    const row = fx.stock.normal.items[1]!;
    const fullStock = { ...fx.stock.normal, items: Array.from({ length: 100 }, (_, i) => ({ ...row, sku: `SKU-${i}`, name: `${row.name} ${i}` })) };
    expect(showStockOut.safeParse(fullStock).success).toBe(true);
    expect(JSON.stringify(fullStock).length).toBeLessThan(40_000);
    const l = fx.orders.manager.lines[0]!;
    const bigOrder = { ...fx.orders.manager, lines: Array.from({ length: 100 }, (_, i) => ({ ...l, sku: `SKU-${i}` })) };
    expect(orderOut.safeParse(bigOrder).success).toBe(true);
    expect(JSON.stringify(bigOrder).length).toBeLessThan(40_000);
  });

  it("show_stock can't be asked for more than 100 rows at once", async () => {
    const r = await callTool("show_stock", { limit: 500 });
    expect(r.result.isError).toBe(true);
  });
});

// ---- the widgets' source and small helpers -----------------------------------

const sources = import.meta.glob("../widgets/src/**/*.{ts,tsx}", { query: "?raw", import: "default", eager: true }) as Record<string, string>;

describe("widget source rules", () => {
  it("finds the four screens and the library", () => {
    for (const name of ["stock-table", "reorder-form", "order-card", "dashboard"]) expect(Object.keys(sources), name).toContain(`../widgets/src/${name}.tsx`);
  });

  it("never renders text as HTML (product, supplier and people's names are data, not markup)", () => {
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

  it("the order card opens a link only after checking it is a wa.me link", () => {
    const card = sources["../widgets/src/order-card.tsx"]!;
    expect(card).toMatch(/isWhatsAppLink\(o\.whatsapp_link\)/);
    expect(card.match(/openLink\(/g)?.length).toBe(1);
  });

  it("the order card shows approve and reject only from the server's you_can", () => {
    const card = sources["../widgets/src/order-card.tsx"]!;
    expect(card).toMatch(/can\.approve && \(/);
    expect(card).toMatch(/can\.reject && \(/);
    // The role itself is never decided in the page.
    expect(card.replace(/\/\/.*$/gm, "")).not.toMatch(/\.role\b|"owner"|"admin"|"member"/);
  });
});

describe("widget helpers", () => {
  it("writes rupees the way the shop does", () => {
    expect(rs(153400)).toBe("Rs 153,400");
    expect(rs(2949.6)).toBe("Rs 2,950");
    expect(rs(-500)).toBe("-Rs 500");
    expect(rs(Number.NaN)).toBe("Rs 0");
    expect(count(1250)).toBe("1,250");
  });

  it("scales bars to the biggest value and never divides by zero", () => {
    expect(barShares([50, 100, 25])).toEqual([0.5, 1, 0.25]);
    expect(barShares([0, 0])).toEqual([0, 0]);
    expect(barShares([-5, Number.NaN, 10])).toEqual([0, 0, 1]);
    expect(barShares([])).toEqual([]);
    expect(compact(1_200_000)).toBe("1.2M");
  });

  it("accepts only the quantities add_to_order accepts", () => {
    expect(parseQuantity("1")).toBe(1);
    expect(parseQuantity(" 210 ")).toBe(210);
    expect(parseQuantity(String(MAX_QTY))).toBe(MAX_QTY);
    for (const bad of ["0", String(MAX_QTY + 1), "-3", "1.5", "abc", "", "1e3", "12 bags"]) expect(parseQuantity(bad), bad).toBeNull();
  });

  it("says days left in words staff read", () => {
    expect(daysLeft(1.5, 18)).toBe("1.5 days");
    expect(daysLeft(1, 5)).toBe("1 day");
    expect(daysLeft(12.4, 30)).toBe("12 days");
    expect(daysLeft(450, 180)).toBe("60+ days");
    expect(daysLeft(undefined, 40)).toBe("No sales");
    expect(daysLeft(undefined, 0)).toBe("Out");
  });

  it("names order statuses and shortens dates", () => {
    expect(orderStatusLabel("submitted")).toBe("Waiting for approval");
    expect(orderStatusLabel("partially_received")).toBe("Partly received");
    expect(shortDate("2026-12-13T05:00:00.000Z")).toBe("13 Dec 2026");
    expect(shortDate("2026-12-01")).toBe("1 Dec 2026");
    expect(shortDate("soon")).toBe("soon");
  });

  it("opens only https://wa.me links", () => {
    expect(isWhatsAppLink(fx.orders.approved.whatsapp_link!)).toBe(true);
    for (const bad of ["javascript:alert(1)", "http://wa.me/92300", "https://wa.me.evil.com/1", "https://evil.com/?wa.me", "not a url"]) expect(isWhatsAppLink(bad), bad).toBe(false);
  });
});
