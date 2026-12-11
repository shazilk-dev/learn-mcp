import type { Case, Widget } from "./cases.ts";

// How one eval case is marked. Pure code with no network, so it is unit-tested
// (test/evals-score.test.ts). Tool, arguments and widget are scored apart: a
// right-looking answer can come from the wrong tool.
export interface ToolCall {
  name: string;
  input: Record<string, unknown>;
}

export interface Score {
  tool: boolean;
  args: boolean;
  widget: boolean;
  pass: boolean;
}

// `call` is the model's first tool call, or null when it called none.
// `widgetOf` says which screen a tool opens (read from the server's tools/list).
export function score(test: Case, call: ToolCall | null, widgetOf: (tool: string) => Widget): Score {
  const widget = (call ? widgetOf(call.name) : null) === test.widget;
  if (test.accept.length === 0) {
    const quiet = call === null;
    return { tool: quiet, args: quiet, widget: quiet, pass: quiet };
  }
  const sameTool = test.accept.filter((a) => a.tool === call?.name);
  const tool = sameTool.length > 0;
  const args = sameTool.some((a) => Object.entries(a.args ?? {}).every(([key, value]) => call!.input[key] === value));
  // A second acceptable tool may open no screen (or another one). Then the
  // widget only has to match what the first, preferred tool promises.
  const preferred = call?.name === test.accept[0]!.tool;
  const widgetOk = preferred ? widget : tool;
  return { tool, args, widget: widgetOk, pass: tool && args && widgetOk };
}
