import { applyDocumentTheme, type App } from "@modelcontextprotocol/ext-apps";
import { useApp, useHostStyles } from "@modelcontextprotocol/ext-apps/react";
import { useCallback, useState } from "react";

// What a widget knows about its tool call: waiting for the host, showing data,
// or showing a message (the tool answered with an error, or sent no data).
export type WidgetState<T> =
  | { kind: "waiting" }
  | { kind: "data"; data: T; input: Record<string, unknown> }
  | { kind: "message"; text: string; isError: boolean };

interface ToolResultLike {
  content?: { type: string; text?: string }[];
  structuredContent?: unknown;
  isError?: boolean;
}

// The text part of a tool result: what the model sees, and our fallback when a
// host sends no structuredContent.
export function textOf(result: ToolResultLike): string {
  return (result.content ?? []).map((c) => (c.type === "text" && c.text ? c.text : "")).join("\n").trim();
}

// Connects to the host with the STANDARD MCP Apps APIs only (no client-specific
// calls), follows the host's theme and fonts, and turns the tool result into a
// WidgetState. `isData` is the widget's own check that the data has the shape it needs.
export function useWidget<T>(name: string, isData: (value: unknown) => value is T) {
  const [state, setState] = useState<WidgetState<T>>({ kind: "waiting" });
  const [input, setInput] = useState<Record<string, unknown>>({});

  const { app, error } = useApp({
    appInfo: { name, version: "1.0.0" },
    capabilities: {},
    onAppCreated: (created: App) => {
      created.ontoolinput = (params) => setInput((params.arguments as Record<string, unknown> | undefined) ?? {});
      created.ontoolresult = (result) => {
        const r = result as ToolResultLike;
        if (r.isError) return setState({ kind: "message", text: textOf(r) || "The tool reported an error.", isError: true });
        if (isData(r.structuredContent)) return setState((s) => ({ kind: "data", data: r.structuredContent as T, input: s.kind === "data" ? s.input : {} }));
        setState({ kind: "message", text: textOf(r) || "The tool sent no data to show.", isError: false });
      };
      created.onhostcontextchanged = (ctx) => {
        if (ctx.theme) applyDocumentTheme(ctx.theme);
      };
    },
  });
  // Variables and fonts the host sends (colours, spacing): the widget uses them via CSS.
  useHostStyles(app, app?.getHostContext());

  // The tool's input arrives in a separate message; keep it with the data so a
  // widget can repeat the same call for the next page.
  const merged: WidgetState<T> = state.kind === "data" ? { ...state, input } : state;
  const connectionError = error ? `Could not connect to the chat app: ${error.message}` : null;
  const call = useCallback(
    (toolName: string, args: Record<string, unknown>) => {
      if (!app) throw new Error("Not connected yet.");
      return app.callServerTool({ name: toolName, arguments: args });
    },
    [app],
  );
  return { app, state: merged, connectionError, call };
}
