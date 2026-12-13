// A tiny stand-in for Claude or ChatGPT, for looking at the widgets on your own
// computer. It uses ext-apps' own AppBridge (the host half of MCP Apps), so the
// widget talks to it exactly as it would talk to a real host: initialise, receive
// the tool input and result, call tools back, follow the theme.
//
//   npm run preview:widgets   then open http://localhost:4173/?widget=orders-table&scenario=normal&theme=dark
import { AppBridge, PostMessageTransport } from "@modelcontextprotocol/ext-apps/app-bridge";
import { useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import * as fx from "./fixtures";

type Scenario = { input: Record<string, unknown>; result: unknown; calls?: Record<string, (args: Record<string, unknown>) => unknown> };

const ok = (structuredContent: unknown, t: string) => ({ content: [{ type: "text", text: t }], structuredContent });

const SCENARIOS: Record<string, Record<string, Scenario>> = {
  "orders-table": {
    normal: {
      input: { limit: 8 },
      result: ok(fx.orders.normal, "8 orders"),
      calls: { list_orders: () => ok(fx.orders.page2, "5 orders"), get_order: () => ok(fx.detail, "SO-0210") },
    },
    empty: { input: {}, result: ok(fx.orders.empty, "No orders match these filters.") },
    error: { input: {}, result: fx.failure("Your company has no sales data yet. An admin can load the demo data.") },
    xss: { input: {}, result: ok(fx.orders.xss, "4 orders") },
    "page-error": { input: {}, result: ok(fx.orders.normal, "8 orders"), calls: { list_orders: () => fx.failure("The sales database could not answer right now. Try again in a minute.") } },
    "text-only": { input: {}, result: { content: [{ type: "text", text: "SO-0210 | 2026-11-28 | Khyber Wholesale | 2 lines | 31700 PKR" }] } },
  },
  "sales-chart": {
    month: { input: { group_by: "month" }, result: ok(fx.summaries.month, "12 months") },
    product: { input: { group_by: "product" }, result: ok(fx.summaries.product, "5 rows") },
    empty: { input: { group_by: "product" }, result: ok(fx.summaries.empty, "(no sales in this period)") },
    error: { input: {}, result: fx.failure("Pick a month between 2020-01 and today.") },
  },
  dashboard: {
    overview: { input: {}, result: ok(fx.dashboard.overview, "dashboard"), calls: { show_dashboard: () => ok(fx.dashboard.quarter, "dashboard") } },
    pending: { input: {}, result: ok(fx.dashboard.pending, "dashboard") },
    error: { input: {}, result: fx.failure("Your company has no sales data yet. An admin can load it or import orders.") },
  },
  "order-form": {
    normal: { input: {}, result: ok({ form: "order" }, "form open"), calls: { find_customers_and_products: () => ok(fx.lookup, "found"), create_order: () => ok(fx.created, "created") } },
    "create-error": {
      input: {},
      result: ok({ form: "order" }, "form open"),
      calls: { find_customers_and_products: () => ok(fx.lookup, "found"), create_order: () => fx.failure("Your company reached its daily limit of new orders. Try again tomorrow.") },
    },
  },
};

const LIGHT = { "--color-background-primary": "#ffffff", "--color-background-secondary": "#f5f5f4", "--color-text-primary": "#1c1917", "--color-text-secondary": "#57534e", "--color-border-secondary": "#d6d3d1", "--color-text-info": "#1d4ed8", "--color-text-danger": "#b91c1c", "--color-text-warning": "#b45309" };
const DARK = { "--color-background-primary": "#262626", "--color-background-secondary": "#333333", "--color-text-primary": "#fafafa", "--color-text-secondary": "#d4d4d4", "--color-border-secondary": "#525252", "--color-text-info": "#93c5fd", "--color-text-danger": "#fca5a5", "--color-text-warning": "#fcd34d" };

function Host() {
  const q = new URLSearchParams(location.search);
  const widget = q.get("widget") ?? "orders-table";
  const scenario = q.get("scenario") ?? Object.keys(SCENARIOS[widget] ?? {})[0] ?? "normal";
  const theme = q.get("theme") === "dark" ? "dark" : "light";
  const frame = useRef<HTMLIFrameElement>(null);
  const [html, setHtml] = useState<string | null>(null);
  const [log, setLog] = useState<string[]>([]);

  useEffect(() => {
    fetch(`/${widget}/${widget}.html`).then((r) => r.text()).then(setHtml);
  }, [widget]);

  useEffect(() => {
    const iframe = frame.current;
    const sc = SCENARIOS[widget]?.[scenario];
    if (!iframe || !html || !sc) return;
    const bridge = new AppBridge(null, { name: "preview-host", version: "1.0.0" }, { serverTools: {}, openLinks: {} });
    bridge.oncalltool = async (params) => {
      setLog((l) => [...l, `callTool ${params.name} ${JSON.stringify(params.arguments)}`]);
      const handler = sc.calls?.[params.name];
      return (handler ? handler((params.arguments ?? {}) as Record<string, unknown>) : fx.failure("not in this scenario")) as never;
    };
    bridge.onupdatemodelcontext = async (params) => {
      setLog((l) => [...l, `updateModelContext ${JSON.stringify(params.content)}`]);
      return {};
    };
    bridge.onsizechange = ({ height }) => {
      if (height) iframe.style.height = `${height}px`;
    };
    bridge.oninitialized = () => {
      setLog((l) => [...l, "initialized"]);
      void bridge.sendToolInput({ arguments: sc.input });
      void bridge.sendToolResult(sc.result as never);
    };
    iframe.onload = () => {
      const win = iframe.contentWindow;
      if (win) void bridge.connect(new PostMessageTransport(win, win));
      bridge.setHostContext({ theme, styles: { variables: theme === "dark" ? DARK : LIGHT } as never, displayMode: "inline", platform: "web" });
    };
    iframe.srcdoc = html;
    return () => void bridge.close().catch(() => {});
  }, [html, widget, scenario, theme]);

  return (
    <div style={{ font: "13px system-ui", padding: 16, background: theme === "dark" ? "#262626" : "#fff", color: theme === "dark" ? "#fafafa" : "#111", minHeight: "100vh" }}>
      <p>
        <b>Preview host</b>: widget <code>{widget}</code>, scenario <code>{scenario}</code>, theme <code>{theme}</code>. Scenarios:{" "}
        {Object.entries(SCENARIOS).flatMap(([w, s]) => Object.keys(s).map((n) => (
          <a key={`${w}${n}`} style={{ marginRight: 8, color: "inherit" }} href={`?widget=${w}&scenario=${n}&theme=${theme}`}>{w}/{n}</a>
        )))}
      </p>
      <iframe ref={frame} title={widget} sandbox="allow-scripts" style={{ width: "100%", maxWidth: 640, height: 300, border: "1px solid #888", borderRadius: 8, background: "transparent" }} />
      <pre style={{ fontSize: 11, opacity: 0.8 }}>{log.join("\n")}</pre>
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<Host />);
