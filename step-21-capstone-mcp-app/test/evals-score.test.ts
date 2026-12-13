// Phase 6: the eval set and its scorer, checked without calling any model.
// This is what stops a renamed tool or screen from leaving the eval set behind.
import { describe, expect, it } from "vitest";
import tools from "../evals/tools.json";
import { CASES, type Case, type Widget } from "../evals/cases";
import { score } from "../evals/score";
import { TOOL_POLICY } from "../src/tool-policy";

// The real screens, from the saved tool contract (written by test/release.test.ts).
const screens = new Map((tools as { name: string; screen: string | null }[]).map((t) => [t.name, (/\/([a-z-]+)\.html$/.exec(t.screen ?? "")?.[1] ?? null) as Widget]));
const widgetOf = (tool: string): Widget => screens.get(tool) ?? null;

const short: Case = {
  id: 1,
  who: "staff",
  language: "english",
  prompt: "The delivery for PO-0011 came: only 8 bags instead of 10.",
  widget: "order-card",
  accept: [{ tool: "record_delivery", args: { po_number: "PO-0011" } }, { tool: "get_purchase_order", args: { po_number: "PO-0011" } }],
};

describe("the eval set", () => {
  it("has 25 different prompts from staff, managers and the owner, in English and Roman Urdu", () => {
    expect(CASES).toHaveLength(25);
    expect(new Set(CASES.map((c) => c.id)).size).toBe(25);
    expect(new Set(CASES.map((c) => c.prompt)).size).toBe(25);
    expect(new Set(CASES.map((c) => c.who))).toEqual(new Set(["staff", "manager", "owner"]));
    expect(CASES.filter((c) => c.language === "roman-urdu").length).toBeGreaterThanOrEqual(8);
  });

  it("expects only tools that exist", () => {
    for (const c of CASES) for (const a of c.accept) expect(Object.keys(TOOL_POLICY), `case ${c.id}`).toContain(a.tool);
  });

  it("covers all four screens, and each expected screen is the one its tool really opens", () => {
    expect(new Set(CASES.map((c) => c.widget).filter(Boolean))).toEqual(new Set(["stock-table", "reorder-form", "order-card", "dashboard"]));
    for (const c of CASES) for (const a of c.accept) expect(widgetOf(a.tool), `case ${c.id} ${a.tool}`).toBe(a.widget !== undefined ? a.widget : c.widget);
  });

  it("covers the five things the client said must work", () => {
    const tools = new Set(CASES.flatMap((c) => c.accept.map((a) => a.tool)));
    // low stock, many sales in one message, approve an order, a short delivery
    for (const t of ["show_stock", "record_stock_out", "approve_order", "record_delivery"]) expect(tools).toContain(t);
    expect(CASES.find((c) => c.accept.some((a) => a.tool === "show_stock" && a.args?.filter === "low"))).toBeDefined();
    // (no other shop's data visible is not a tool choice: tests/tenancy/ and test/sql/ prove it)
  });

  it("runs for real only prompts whose every accepted tool needs just the read scope", () => {
    const live = CASES.filter((c) => c.live);
    expect(live.length).toBeGreaterThanOrEqual(5);
    for (const c of live) for (const a of c.accept) expect(TOOL_POLICY[a.tool]!.scope, `case ${c.id}`).toBe("read");
  });
});

describe("scoring", () => {
  const call = (name: string, input: Record<string, unknown> = {}) => ({ name, input });

  it("passes the right tool with the right arguments, extra ones allowed", () => {
    expect(score(short, call("record_delivery", { po_number: "PO-0011", lines: [] }), widgetOf)).toEqual({ tool: true, args: true, widget: true, pass: true });
  });

  it("fails the right tool with a wrong argument", () => {
    expect(score(short, call("record_delivery", { po_number: "PO-0012" }), widgetOf)).toMatchObject({ tool: true, args: false, pass: false });
  });

  it("fails the wrong tool, and no tool at all", () => {
    expect(score(short, call("record_stock_out"), widgetOf)).toMatchObject({ tool: false, widget: false, pass: false });
    expect(score(short, null, widgetOf)).toMatchObject({ tool: false, pass: false });
  });

  it("accepts a second good way", () => {
    expect(score(short, call("get_purchase_order", { po_number: "PO-0011" }), widgetOf).pass).toBe(true);
  });

  it("fails a text-only answer where a screen was expected", () => {
    const lowStock: Case = { ...short, widget: "stock-table", accept: [{ tool: "show_stock" }, { tool: "find_products" }] };
    expect(score(lowStock, call("find_products"), widgetOf)).toMatchObject({ tool: true, widget: false, pass: false });
  });

  it("expects silence when no tool fits", () => {
    const none: Case = { ...short, accept: [], widget: null };
    expect(score(none, null, widgetOf).pass).toBe(true);
    expect(score(none, call("whats_pending"), widgetOf).pass).toBe(false);
  });
});
