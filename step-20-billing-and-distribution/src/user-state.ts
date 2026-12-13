import { DurableObject } from "cloudflare:workers";
import { tenantObjectName, type TenantContext } from "./tenant";
import { logLine } from "./observe";
import {
  DRAFT_TTL_MS,
  MAX_DRAFT_LINES,
  MAX_QUANTITY,
  WRITE_LIMIT,
  WRITE_WINDOW_MS,
  type Draft,
  type DraftLine,
  type DraftState,
  type EditResult,
  type SubmitStart,
  type Submitted,
  type WriteSlot,
} from "./draft-rules";

// ---------------------------------------------------------------------------
// Step 11: one small, strongly consistent store per signed-in user.
//
// There is ONE UserState object for each (company, user). It holds two things:
//   * the user's draft order, built over several tool calls, and
//   * the times of their last write calls, for the rate limit.
//
// Why a Durable Object and not something else:
//   * Worker memory: the next request may reach another copy of the Worker.
//   * Workers KV: can be up to a minute out of date, so two calls could both
//     read "19 calls so far".
//   * Neon: right for business records (the ORDER goes there), wrong for a
//     counter that changes on every call and a draft that may be thrown away.
// Every request for one name reaches the SAME object, which runs on one thread.
//
// The read-check-write in each method below uses the SYNCHRONOUS storage API
// (ctx.storage.kv) with no `await` in between, so no other call can slip into
// the middle of it. That is what makes the limit exact.
//
// The MCP handler stays stateless: this is application state behind the
// verified user, not an MCP session.
// ---------------------------------------------------------------------------

export * from "./draft-rules";

export class UserState extends DurableObject<Env> {
  // ---- the rate limit ---------------------------------------------------------

  // "May this user make one more write call now?" A sliding window: we keep the
  // time of every allowed call of the last 60 seconds. A refused call is not
  // recorded, so retrying too early never pushes the wait further away.
  // `now` exists for the tests; the server never passes it.
  takeWriteSlot(now: number = Date.now()): WriteSlot {
    const recent = this.recentWrites(now);
    if (recent.length >= WRITE_LIMIT) {
      const freeAt = recent[0]! + WRITE_WINDOW_MS; // when the oldest one leaves the window
      return { allowed: false, retryAfterSeconds: Math.max(1, Math.ceil((freeAt - now) / 1000)) };
    }
    this.ctx.storage.kv.put("writes", [...recent, now]);
    return { allowed: true };
  }

  private recentWrites(now: number): number[] {
    const all = this.ctx.storage.kv.get<number[]>("writes") ?? [];
    return all.filter((at) => at > now - WRITE_WINDOW_MS);
  }

  // ---- the draft order ----------------------------------------------------------

  getDraft(): DraftState {
    return { draft: this.draft(), lastSubmitted: this.ctx.storage.kv.get<Submitted>("lastSubmitted") ?? null };
  }

  private draft(): Draft | null {
    return this.ctx.storage.kv.get<Draft>("draft") ?? null;
  }

  // Adds quantities to the draft (the same product twice becomes one line) and
  // sets the customer if one is given. Either every change applies or none.
  async addToDraft(change: { customerId?: number; lines: DraftLine[] }): Promise<EditResult> {
    const draft = this.draft() ?? { id: crypto.randomUUID(), customerId: null, lines: [], updatedAt: 0, submitting: false };
    if (draft.submitting) return { ok: false, problem: "submitting" };
    const quantities = new Map(draft.lines.map((l) => [l.productId, l.quantity]));
    for (const line of change.lines) quantities.set(line.productId, (quantities.get(line.productId) ?? 0) + line.quantity);
    if (quantities.size > MAX_DRAFT_LINES) return { ok: false, problem: "too_many_lines" };
    if ([...quantities.values()].some((q) => q > MAX_QUANTITY)) return { ok: false, problem: "quantity_too_large" };
    return this.save({
      ...draft,
      customerId: change.customerId ?? draft.customerId,
      lines: [...quantities].map(([productId, quantity]) => ({ productId, quantity })),
    });
  }

  async removeLine(productId: number): Promise<EditResult> {
    const draft = this.draft();
    if (draft?.submitting) return { ok: false, problem: "submitting" };
    if (!draft?.lines.some((l) => l.productId === productId)) return { ok: false, problem: "not_in_draft" };
    return this.save({ ...draft, lines: draft.lines.filter((l) => l.productId !== productId) });
  }

  // Throws the whole draft away, even one that is being submitted (the way out
  // if the user gives up on it). Says what was there.
  clearDraft(): { had: boolean; wasSubmitting: boolean } {
    const draft = this.draft();
    this.ctx.storage.kv.delete("draft");
    return { had: draft !== null, wasSubmitting: draft?.submitting ?? false };
  }

  // Every change restarts the 24 hours.
  private async save(draft: Draft): Promise<EditResult> {
    const saved = { ...draft, updatedAt: Date.now() };
    this.ctx.storage.kv.put("draft", saved);
    await this.ctx.storage.setAlarm(saved.updatedAt + DRAFT_TTL_MS);
    return { ok: true, draft: saved };
  }

  // ---- submitting ---------------------------------------------------------------
  //
  // submit_draft is three calls: begin (here), write the order in Neon, then
  // finish (it was saved) or release (it was refused). If the answer from Neon
  // is lost, neither runs: the draft stays "submitting" with the SAME id, and
  // submitting again finds the order if it was saved.

  async beginSubmit(): Promise<SubmitStart> {
    const draft = this.draft();
    if (!draft) return { kind: "empty", lastSubmitted: this.getDraft().lastSubmitted };
    if (draft.customerId === null) return { kind: "incomplete", missing: "customer" };
    if (draft.lines.length === 0) return { kind: "incomplete", missing: "lines" };
    const sealed = { ...draft, submitting: true };
    await this.save(sealed);
    return { kind: "ready", draft: sealed };
  }

  // The database REFUSED the order and rolled back: the user may edit again.
  releaseSubmit(draftId: string): void {
    const draft = this.draft();
    if (draft?.id === draftId) this.ctx.storage.kv.put("draft", { ...draft, submitting: false });
  }

  // The order IS saved: only now is the draft removed.
  async finishSubmit(draftId: string, orderId: string): Promise<void> {
    if (this.draft()?.id === draftId) this.ctx.storage.kv.delete("draft");
    const at = Date.now();
    this.ctx.storage.kv.put("lastSubmitted", { orderId, at } satisfies Submitted);
    await this.ctx.storage.setAlarm(at + DRAFT_TTL_MS);
  }

  // ---- clean-up -------------------------------------------------------------------

  // Cloudflare calls this at the time set above, even if the object has been
  // asleep (an idle object leaves memory; its storage and alarm stay). No person
  // is behind this call, so it only ever deletes this object's own data. It may
  // run more than once, which is harmless.
  async alarm(): Promise<void> {
    const now = Date.now();
    const { draft, lastSubmitted } = this.getDraft();
    // Something newer than a day? Come back when it is a day old.
    if (draft && now - draft.updatedAt < DRAFT_TTL_MS) return this.ctx.storage.setAlarm(draft.updatedAt + DRAFT_TTL_MS);
    if (draft) {
      this.ctx.storage.kv.delete("draft");
      logLine("operation", { tenant: this.ctx.id.name, actor: "service:draft-expiry", name: "draft_expiry", outcome: "draft_expired" });
    }
    if (lastSubmitted && now - lastSubmitted.at < DRAFT_TTL_MS) return this.ctx.storage.setAlarm(lastSubmitted.at + DRAFT_TTL_MS);
    this.ctx.storage.kv.delete("lastSubmitted");
    // Nothing left that matters: empty the object so it costs nothing.
    if (this.recentWrites(now).length === 0) await this.ctx.storage.deleteAll();
  }
}

// The ONLY way to reach a user's object. Its name is built from the verified
// company and user (the tenant context), never from anything a tool was given:
// if a name could come from tool input, text read by the model could point it
// at another person's draft.
export function userStateFor(namespace: DurableObjectNamespace<UserState>, who: Pick<TenantContext, "orgId" | "userId">) {
  return namespace.getByName(tenantObjectName(who));
}

export type UserStateStub = ReturnType<typeof userStateFor>;
