import { McpServer, ResourceNotFoundError, ResourceTemplate } from "@modelcontextprotocol/server";
import type { Identity } from "./tenant";
import { NOTE_ID_PATTERN, getNote, listNotes } from "./notes";

// Resources are read-only data with an address. Here every note has the
// address note://<id>. Who decides to use them? The APP or the USER (they
// attach a note to the chat), not the model. That is the difference from tools.
//
// A resource TEMPLATE is one pattern, note://{id}, that covers every note.
export function registerNoteResources(server: McpServer, kv: KVNamespace, who: Identity): void {
  server.registerResource(
    "note",
    new ResourceTemplate("note://{id}", {
      // resources/list: show the app what exists, so the user can pick one.
      // Only the first 50 notes are listed to keep the answer small for the model's context.
      list: async () => {
        const { notes } = await listNotes(kv, who, { limit: 50 });
        return {
          resources: notes.map((n) => ({
            uri: `note://${n.id}`,
            name: n.title,
            title: n.title,
            description: `A ${n.category} note saved on ${n.createdAt.slice(0, 10)}.`,
            mimeType: "text/plain",
          })),
        };
      },
    }),
    {
      title: "Account note",
      description: "The full text of one account note, addressed as note://<id>. Get ids from resources/list or the list_notes tool.",
      mimeType: "text/plain",
      // Notes change, so tell clients not to reuse an old answer. 'private'
      // means a shared cache must never hand it to someone else.
      cacheHint: { ttlMs: 0, cacheScope: "private" },
    },
    async (uri, variables) => {
      // variables.id comes from the address the client typed, so it is
      // untrusted input: check it exactly like the tools check their ids.
      const id = String(variables.id ?? "");
      if (!NOTE_ID_PATTERN.test(id)) throw new ResourceNotFoundError(uri.href, `'${id}' is not a note id. Ids look like 'a1b2c3d4'.`);
      const note = await getNote(kv, who, id);
      if (!note) throw new ResourceNotFoundError(uri.href, `No note with id '${id}'.`);
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: "text/plain",
            // The body is data written by users. We hand it over as text and never act on it.
            text: `${note.title} [${note.category}, ${note.createdAt}]\n\n${note.body}`,
          },
        ],
      };
    },
  );
}
