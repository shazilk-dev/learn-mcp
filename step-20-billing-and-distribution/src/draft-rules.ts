// Step 11's numbers and data shapes, in one file with no Cloudflare imports, so
// the tools can use them in the Node SQL tests too. The Durable Object that
// enforces them is user-state.ts.

export const WRITE_LIMIT = 20; // write-tool calls...
export const WRITE_WINDOW_MS = 60_000; // ...in any 60 seconds
export const DRAFT_TTL_MS = 24 * 60 * 60 * 1000; // an untouched draft lives one day
export const MAX_DRAFT_LINES = 50; // the same limits as create_order
export const MAX_QUANTITY = 10_000;

export interface DraftLine {
  productId: number;
  quantity: number;
}

export interface Draft {
  // Saved on the order when it is submitted (orders.draft_id, migration 0014),
  // so submitting the same draft again can never create a second order.
  id: string;
  customerId: number | null;
  lines: DraftLine[];
  updatedAt: number;
  // true from the moment submit_draft starts until we KNOW how it ended. While
  // true the draft can't be edited: the order may already be in the database.
  submitting: boolean;
}

// The last draft that became an order, kept for a day, so a repeated
// submit_draft can say "already saved as SO-0210" instead of "nothing there".
export interface Submitted {
  orderId: string;
  at: number;
}

export interface DraftState {
  draft: Draft | null;
  lastSubmitted: Submitted | null;
}

export type WriteSlot = { allowed: true } | { allowed: false; retryAfterSeconds: number };
export type EditResult = { ok: true; draft: Draft | null } | { ok: false; problem: "submitting" | "too_many_lines" | "quantity_too_large" | "not_in_draft" };
export type SubmitStart = { kind: "ready"; draft: Draft } | { kind: "empty"; lastSubmitted: Submitted | null } | { kind: "incomplete"; missing: "customer" | "lines" };
