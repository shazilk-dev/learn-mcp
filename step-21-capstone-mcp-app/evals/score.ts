import type { Case, Widget } from "./cases.ts";

// Copied from step 20 unchanged in logic. How one eval case is marked. Pure code with no network, so it is unit-tested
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
  if (test.accept.length === 0) {
    const quiet = call === null;
    return { tool: quiet, args: quiet, widget: quiet, pass: quiet };
  }
  const sameTool = test.accept.filter((a) => a.tool === call?.name);
  const tool = sameTool.length > 0;
  const matches = (given: unknown, value: unknown) => (Array.isArray(value) ? Array.isArray(given) && value.every((v) => given.includes(v)) : given === value);
  const right = sameTool.find((a) => Object.entries(a.args ?? {}).every(([key, value]) => matches(call!.input[key], value)));
  const args = right !== undefined;
  // The screen the user should really see. An accepted answer may name its own
  // (a second good way that opens a different screen).
  const matched = right ?? sameTool[0];
  const screen = matched && matched.widget !== undefined ? matched.widget : test.widget;
  const widgetOk = (call ? widgetOf(call.name) : null) === screen;
  return { tool, args, widget: widgetOk, pass: tool && args && widgetOk };
}
