// Step 17: the eval set and its scorer, checked without calling any model.
// This is what stops a renamed tool from leaving the eval set behind.
import { describe, expect, it } from "vitest";
import { CASES, type Case, type Widget } from "../evals/cases";
import { score } from "../evals/score";
import { TOOL_POLICY } from "../src/tool-policy";

const widgetOf = (tool: string): Widget => (tool === "list_orders" ? "orders-table" : tool === "get_sales_summary" ? "sales-chart" : null);
const march: Case = {
  id: 1,
  who: "manager",
  prompt: "How did we do in March?",
  widget: "sales-chart",
  accept: [{ tool: "get_sales_summary", args: { month: "2026-03" } }, { tool: "answer_business_question", args: { question: "monthly_revenue" }, widget: null }],
};

describe("the eval set", () => {
  it("has 30 different prompts from a manager and from staff", () => {
    expect(CASES).toHaveLength(30);
    expect(new Set(CASES.map((c) => c.id)).size).toBe(30);
    expect(new Set(CASES.map((c) => c.prompt)).size).toBe(30);
    expect(new Set(CASES.map((c) => c.who))).toEqual(new Set(["manager", "staff"]));
  });

  it("expects only tools that exist", () => {
    for (const c of CASES) for (const a of c.accept) expect(Object.keys(TOOL_POLICY), `case ${c.id}`).toContain(a.tool);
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
    expect(score(march, call("get_sales_summary", { group_by: "month", month: "2026-03" }), widgetOf)).toEqual({ tool: true, args: true, widget: true, pass: true });
  });

  it("fails the right tool with a wrong argument", () => {
    expect(score(march, call("get_sales_summary", { month: "2026-04" }), widgetOf)).toMatchObject({ tool: true, args: false, pass: false });
  });

  it("fails the wrong tool, and no tool at all", () => {
    expect(score(march, call("list_orders"), widgetOf)).toMatchObject({ tool: false, widget: false, pass: false });
    expect(score(march, null, widgetOf)).toMatchObject({ tool: false, pass: false });
  });

  it("accepts a second good way that names its own screen", () => {
    expect(score(march, call("answer_business_question", { question: "monthly_revenue" }), widgetOf).pass).toBe(true);
  });

  it("fails a text answer where a chart was expected", () => {
    const chartOnly: Case = { ...march, accept: [{ tool: "answer_business_question" }] };
    expect(score(chartOnly, call("answer_business_question", { question: "top_products" }), widgetOf)).toMatchObject({ tool: true, widget: false, pass: false });
  });

  it("expects silence when no tool fits", () => {
    const none: Case = { ...march, accept: [], widget: null };
    expect(score(none, null, widgetOf).pass).toBe(true);
    expect(score(none, call("list_orders"), widgetOf).pass).toBe(false);
  });
});
