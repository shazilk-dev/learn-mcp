// A tiny stand-in for Claude or ChatGPT, for looking at the widgets on your own
// computer. It uses ext-apps' own AppBridge (the host half of MCP Apps), so the
// widget talks to it exactly as it would talk to a real host: initialise, receive
// the tool input and result, call tools back, follow the theme.
//
//   npm run preview:widgets   then open http://localhost:4173/?widget=<name>&scenario=normal&theme=dark
import { AppBridge, PostMessageTransport } from "@modelcontextprotocol/ext-apps/app-bridge";
import { useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import * as fx from "./fixtures";

type Scenario = { input: Record<string, unknown>; result: unknown; calls?: Record<string, (args: Record<string, unknown>) => unknown> };

// One entry per widget: its scenarios (Phase 4 adds them).
const SCENARIOS: Record<string, Record<string, Scenario>> = {};

const LIGHT = { "--color-background-primary": "#ffffff", "--color-background-secondary": "#f5f5f4", "--color-text-primary": "#1c1917", "--color-text-secondary": "#57534e", "--color-border-secondary": "#d6d3d1", "--color-text-info": "#1d4ed8", "--color-text-danger": "#b91c1c", "--color-text-warning": "#b45309" };
const DARK = { "--color-background-primary": "#262626", "--color-background-secondary": "#333333", "--color-text-primary": "#fafafa", "--color-text-secondary": "#d4d4d4", "--color-border-secondary": "#525252", "--color-text-info": "#93c5fd", "--color-text-danger": "#fca5a5", "--color-text-warning": "#fcd34d" };

function Host() {
  const q = new URLSearchParams(location.search);
  const widget = q.get("widget") ?? Object.keys(SCENARIOS)[0] ?? "";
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
