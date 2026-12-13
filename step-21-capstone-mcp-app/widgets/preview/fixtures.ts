// Sample tool results for the preview page (made-up data, no company's real rows).
// Every scenario is a state a widget must handle: normal, empty, error, hostile text.
// Phase 4 adds the inventory widgets' scenarios here.

type Result = { content: { type: "text"; text: string }[]; structuredContent?: Record<string, unknown>; isError?: boolean };
const text = (t: string): Result["content"] => [{ type: "text", text: t }];
export const failure = (t: string): Result => ({ content: text(t), isError: true });
