// A tiny stand-in for Claude or ChatGPT, for looking at the widgets on your own
// computer. It uses ext-apps' own AppBridge (the host half of MCP Apps), so the
// widget talks to it exactly as it would talk to a real host: initialise, receive
// the tool input and result, call tools back, follow the theme.
//
//   npm run preview:widgets   then open http://localhost:4173/?widget=<name>&scenario=normal&theme=dark&w=360
// w=360 sets the frame to a phone's width (the size the screens are designed for first).
import { AppBridge, PostMessageTransport } from "@modelcontextprotocol/ext-apps/app-bridge";
import { useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import * as fx from "./fixtures";

// tool: the tool the result came from, sent as the host's toolInfo (some hosts send it, some don't).
type Scenario = { input: Record<string, unknown>; result: unknown; tool?: string; calls?: Record<string, (args: Record<string, unknown>) => unknown> };

// approve_order as the server answers it: first "needs_confirmation", then,
// with the token and the typed number, the approved order (or a refusal).
const approveFlow = (args: Record<string, unknown>) =>
  !args.confirmation_token
    ? fx.ok(fx.needsConfirmation, "Nothing changed yet. Ask the user to type PO-0012.")
    : args.confirm_text === "PO-0012"
      ? fx.ok(fx.approvedOrder, "Approved.")
      : fx.failure('Not done: confirm_text must be exactly what the user typed, "PO-0012". Nothing was changed.');
const stockCalls = {
  show_stock: (a: Record<string, unknown>) =>
    fx.ok(a.offset ? fx.stock.more : a.filter === "low" ? fx.stock.low : a.filter === "out" ? fx.stock.out : a.filter === "slow" ? fx.stock.slow : fx.stock.normal),
};

// One entry per widget: its scenarios.
const SCENARIOS: Record<string, Record<string, Scenario>> = {
  "stock-table": {
    normal: { input: { filter: "all" }, result: fx.ok(fx.stock.normal), calls: stockCalls },
    low: { input: { filter: "low" }, result: fx.ok(fx.stock.low), calls: stockCalls },
    empty: { input: {}, result: fx.ok(fx.stock.empty) },
    error: { input: {}, result: fx.failure("The inventory database could not answer right now. Please try again in a minute.") },
    xss: { input: {}, result: fx.ok(fx.stock.xss) },
  },
  "reorder-form": {
    normal: { input: {}, result: fx.ok(fx.reorder.normal), calls: { add_to_order: () => fx.ok(fx.added) } },
    refused: { input: {}, result: fx.ok(fx.reorder.normal), calls: { add_to_order: () => fx.failure("Nothing was added. Fix these lines and send all again:\n- SUGAR-50: Sheereen Sugar Agency has no price for it.") } },
    nothing: { input: {}, result: fx.ok(fx.reorder.nothing) },
    xss: { input: {}, result: fx.ok(fx.reorder.xss), calls: { add_to_order: () => fx.ok(fx.added) } },
  },
  "order-card": {
    manager: { input: { po_number: "PO-0012" }, result: fx.ok(fx.orders.manager), calls: { approve_order: approveFlow, reject_order: (a) => fx.ok({ ...fx.orders.rejected, timeline: [...fx.orders.manager.timeline, { step: "rejected", at: "2026-12-13T05:00:00.000Z", by: "you", reason: String(a.reason) }] }) } },
    staff: { input: { po_number: "PO-0012" }, result: fx.ok(fx.orders.staff), calls: { approve_order: () => fx.failure("Forbidden: approve_order needs a manager or the owner.") } },
    overLimit: { input: { po_number: "PO-0012" }, result: fx.ok(fx.orders.overLimit) },
    approved: { input: { po_number: "PO-0012" }, result: fx.ok(fx.orders.approved) },
    rejected: { input: { po_number: "PO-0012" }, result: fx.ok(fx.orders.rejected) },
    short: { input: { po_number: "PO-0010" }, result: fx.ok(fx.orders.short) },
    // The model called approve_order itself, in a client with no confirmation form.
    modelAsks: { input: { po_number: "PO-0012" }, tool: "approve_order", result: fx.ok(fx.needsConfirmation), calls: { approve_order: approveFlow } },
    modelAsksNoToolInfo: { input: { po_number: "PO-0012" }, result: fx.ok(fx.needsConfirmation) },
    xss: { input: { po_number: "PO-0012" }, result: fx.ok(fx.orders.xss) },
  },
  dashboard: {
    normal: { input: {}, result: fx.ok(fx.dashboard.normal) },
    empty: { input: {}, result: fx.ok(fx.dashboard.empty) },
    error: { input: {}, result: fx.failure("The inventory database did not answer in time. It may be waking up. Try again in a few seconds.") },
  },
};

const LIGHT = { "--color-background-primary": "#ffffff", "--color-background-secondary": "#f5f5f4", "--color-text-primary": "#1c1917", "--color-text-secondary": "#57534e", "--color-border-secondary": "#d6d3d1", "--color-text-info": "#1d4ed8", "--color-text-danger": "#b91c1c", "--color-text-warning": "#b45309" };
const DARK = { "--color-background-primary": "#262626", "--color-background-secondary": "#333333", "--color-text-primary": "#fafafa", "--color-text-secondary": "#d4d4d4", "--color-border-secondary": "#525252", "--color-text-info": "#93c5fd", "--color-text-danger": "#fca5a5", "--color-text-warning": "#fcd34d" };

function Host() {
  const q = new URLSearchParams(location.search);
  const widget = q.get("widget") ?? Object.keys(SCENARIOS)[0] ?? "";
  const scenario = q.get("scenario") ?? Object.keys(SCENARIOS[widget] ?? {})[0] ?? "normal";
  const theme = q.get("theme") === "dark" ? "dark" : "light";
  const width = q.get("w") === "360" ? 360 : 640;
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
      bridge.setHostContext({
        theme,
        styles: { variables: theme === "dark" ? DARK : LIGHT } as never,
        displayMode: "inline",
        platform: width === 360 ? "mobile" : "web",
        ...(sc.tool ? { toolInfo: { tool: { name: sc.tool, inputSchema: { type: "object" } } } } : {}),
      } as never);
    };
    iframe.srcdoc = html;
    return () => void bridge.close().catch(() => {});
  }, [html, widget, scenario, theme, width]);

  return (
    <div style={{ font: "13px system-ui", padding: 16, background: theme === "dark" ? "#262626" : "#fff", color: theme === "dark" ? "#fafafa" : "#111", minHeight: "100vh" }}>
      <p>
        <b>Preview host</b>: widget <code>{widget}</code>, scenario <code>{scenario}</code>, theme <code>{theme}</code>, width <code>{width}px</code>. Scenarios:{" "}
        {Object.entries(SCENARIOS).flatMap(([w, s]) => Object.keys(s).map((n) => (
          <a key={`${w}${n}`} style={{ marginRight: 8, color: "inherit" }} href={`?widget=${w}&scenario=${n}&theme=${theme}${width === 360 ? "&w=360" : ""}`}>{w}/{n}</a>
        )))}
      </p>
      <iframe ref={frame} title={widget} sandbox="allow-scripts" style={{ width: width === 360 ? 360 : "100%", maxWidth: width, height: 300, border: "1px solid #888", borderRadius: 8, background: "transparent" }} />
      <pre style={{ fontSize: 11, opacity: 0.8 }}>{log.join("\n")}</pre>
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<Host />);
