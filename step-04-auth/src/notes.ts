import { notePrefix, type Identity } from "./tenant";

// Plain functions that read and write notes in Workers KV. No MCP code here, so
// they are easy to read and to test. The MCP wiring lives in server.ts.
//
// Why KV and not a variable? Cloudflare may run many copies of this Worker, and
// may stop any copy at any time. A note saved in one copy's memory would be
// missing in the next call. KV is shared by every copy.

export const CATEGORIES = ["call", "meeting", "pricing", "follow_up", "other"] as const;
export type Category = (typeof CATEGORIES)[number];

export interface NoteSummary {
  id: string;
  title: string;
  category: Category;
  createdAt: string;
}

export interface Note extends NoteSummary {
  body: string;
}

// Ids are 8 lowercase hex characters (see createNote). Tools and resources both
// check this pattern, so a bad id is refused before it ever reaches KV.
export const NOTE_ID_PATTERN = /^[a-f0-9]{8}$/;

// Every key is org:<orgId>:user:<userId>:note:<id> (built by notePrefix in
// tenant.ts). Listing uses the same prefix, so one user can only ever list,
// read or delete their own notes: another user's keys are simply out of reach.
const keyFor = (who: Identity, id: string) => `${notePrefix(who)}${id}`;

// The list view stores title, category and date as KV *metadata*, so listing
// notes needs one KV call instead of one call per note.
type Metadata = Omit<NoteSummary, "id">;

export async function createNote(
  kv: KVNamespace,
  who: Identity,
  input: { title: string; body: string; category: Category },
  now: Date = new Date(),
): Promise<NoteSummary> {
  // A random id the model cannot guess or choose, so it can never overwrite
  // another note by passing an id that already exists.
  const id = crypto.randomUUID().slice(0, 8);
  const metadata: Metadata = { title: input.title, category: input.category, createdAt: now.toISOString() };
  await kv.put(keyFor(who, id), input.body, { metadata });
  return { id, ...metadata };
}

export async function getNote(kv: KVNamespace, who: Identity, id: string): Promise<Note | null> {
  const { value, metadata } = await kv.getWithMetadata<Metadata>(keyFor(who, id));
  if (value === null || !metadata) return null;
  return { id, ...metadata, body: value };
}

export async function listNotes(
  kv: KVNamespace,
  who: Identity,
  options: { limit: number; cursor?: string },
): Promise<{ notes: NoteSummary[]; nextCursor?: string }> {
  const page = await kv.list<Metadata>({ prefix: notePrefix(who), limit: options.limit, cursor: options.cursor });
  const notes = page.keys.flatMap((key) =>
    key.metadata ? [{ id: key.name.slice(notePrefix(who).length), ...key.metadata }] : [],
  );
  return { notes, nextCursor: page.list_complete ? undefined : page.cursor };
}

// Returns true if a note was deleted, false if there was no such note.
export async function deleteNote(kv: KVNamespace, who: Identity, id: string): Promise<boolean> {
  const existing = await kv.get(keyFor(who, id));
  if (existing === null) return false;
  await kv.delete(keyFor(who, id));
  return true;
}
