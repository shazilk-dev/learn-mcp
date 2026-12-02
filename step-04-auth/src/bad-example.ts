// A DELIBERATELY BAD tool, kept only to compare with the good ones in server.ts.
// It is never imported, so it is never registered and the live server cannot
// offer it. See NOTES.md for why each choice below makes the model call it worse.
//
// Use it as: server.registerTool("do_note", badToolConfig, badToolHandler)

import { z } from "zod";

export const badToolConfig = {
  // Vague name: "do" what with a note? Create it? Read it? Delete it?
  // No description: the model has nothing to decide with.
  // Loose schema: one free-text field for everything, no limits, no enum.
  inputSchema: z.object({
    action: z.string().optional(),
    data: z.any().optional(),
  }),
  // No annotations: the host cannot tell that "delete" is dangerous, so it may
  // not ask the user for confirmation.
};

// One tool that does four jobs, and fails with a message the model cannot use.
export async function badToolHandler(
  { action, data }: { action?: string; data?: unknown },
  kv: KVNamespace,
) {
  if (action === "delete") await kv.delete(`note:${String(data)}`); // no check, no confirmation
  else if (action === "get") return { content: [{ type: "text" as const, text: String(await kv.get(`note:${String(data)}`)) }] };
  else if (action === "add") await kv.put(`note:${crypto.randomUUID().slice(0, 8)}`, String(data));
  else throw new Error("error"); // opaque: what error? what should the model try next?
  return { content: [{ type: "text" as const, text: "ok" }] };
}
