// Step 11: the UserState Durable Object itself, in the real Workers runtime.
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { DRAFT_TTL_MS, MAX_DRAFT_LINES, WRITE_LIMIT, userStateFor, type Draft, type Submitted } from "../src/user-state";

// A new user per test, so no test uses up another one's calls or sees its draft.
let counter = 0;
const someone = (orgId = "company-a", userId = `user-${++counter}`) => ({ orgId, userId });
const objectOf = (who: { orgId: string; userId: string }) => userStateFor(exports.UserState, who);
const LINE = { productId: 1, quantity: 2 };

describe("one object per company and user", () => {
  it("names the object from both, so the same user id in two companies never shares one", async () => {
    const inA = objectOf({ orgId: "company-a", userId: "same-user" });
    const inB = objectOf({ orgId: "company-b", userId: "same-user" });
    expect(inA.id.toString()).not.toBe(inB.id.toString());
    expect(inA.name).toBe("org:company-a:user:same-user");

    await inA.addToDraft({ customerId: 7, lines: [LINE] });
    expect((await inB.getDraft()).draft).toBeNull();
    expect((await inA.getDraft()).draft?.customerId).toBe(7);
  });

  it("keeps two users of ONE company apart, and gives one user the same object every time", async () => {
    const ali = someone();
    const sara = someone();
    await objectOf(ali).addToDraft({ lines: [LINE] });
    expect((await objectOf(sara).getDraft()).draft).toBeNull();
    expect((await objectOf(ali).getDraft()).draft?.lines).toEqual([LINE]);
  });

  it("refuses to build a name from parts that could collide", () => {
    expect(() => objectOf({ orgId: "a:user:b", userId: "c" })).toThrow();
    expect(() => objectOf({ orgId: "", userId: "c" })).toThrow();
  });
});

describe(`the rate limit: ${WRITE_LIMIT} write calls in any 60 seconds`, () => {
  it(`lets exactly ${WRITE_LIMIT} of 25 simultaneous calls through`, async () => {
    const state = objectOf(someone());
    const slots = await Promise.all(Array.from({ length: 25 }, () => state.takeWriteSlot()));
    expect(slots.filter((s) => s.allowed)).toHaveLength(WRITE_LIMIT);
    expect(slots.filter((s) => !s.allowed)).toHaveLength(25 - WRITE_LIMIT);
  });

  it("says how long to wait, and opens again exactly when the oldest call is 60 seconds old", async () => {
    const state = objectOf(someone());
    const start = Date.now();
    for (let i = 0; i < WRITE_LIMIT; i++) expect((await state.takeWriteSlot(start + i * 1000)).allowed).toBe(true);
    // 30 seconds after the first call: wait 30 more.
    expect(await state.takeWriteSlot(start + 30_000)).toEqual({ allowed: false, retryAfterSeconds: 30 });
    expect(await state.takeWriteSlot(start + 59_999)).toEqual({ allowed: false, retryAfterSeconds: 1 });
    // The refused calls were not counted, so the first free place is still at 60s.
    expect((await state.takeWriteSlot(start + 60_000)).allowed).toBe(true);
    expect((await state.takeWriteSlot(start + 60_000)).allowed).toBe(false);
  });

  it("is a SLIDING window: no burst of 40 around a minute boundary", async () => {
    const state = objectOf(someone());
    const start = Date.now();
    for (let i = 0; i < WRITE_LIMIT; i++) await state.takeWriteSlot(start + 59_000);
    expect((await state.takeWriteSlot(start + 61_000)).allowed).toBe(false);
  });

  it("counts each user separately", async () => {
    const busy = objectOf(someone());
    for (let i = 0; i < WRITE_LIMIT; i++) await busy.takeWriteSlot();
    expect((await busy.takeWriteSlot()).allowed).toBe(false);
    expect((await objectOf(someone()).takeWriteSlot()).allowed).toBe(true);
  });
});

describe("the draft", () => {
  it("adds quantities of the same product together and keeps one id while it is edited", async () => {
    const state = objectOf(someone());
    await state.addToDraft({ lines: [LINE] });
    const first = (await state.getDraft()).draft!;
    await state.addToDraft({ customerId: 3, lines: [{ productId: 1, quantity: 5 }, { productId: 2, quantity: 1 }] });
    const second = (await state.getDraft()).draft!;
    expect(second.id).toBe(first.id);
    expect(second.customerId).toBe(3);
    expect(second.lines).toEqual([{ productId: 1, quantity: 7 }, { productId: 2, quantity: 1 }]);
  });

  it("changes nothing when a limit would be broken", async () => {
    const state = objectOf(someone());
    await state.addToDraft({ lines: [{ productId: 1, quantity: 9_999 }] });
    expect(await state.addToDraft({ lines: [{ productId: 2, quantity: 1 }, { productId: 1, quantity: 2 }] })).toEqual({ ok: false, problem: "quantity_too_large" });
    const many = Array.from({ length: MAX_DRAFT_LINES }, (_, i) => ({ productId: 100 + i, quantity: 1 }));
    expect(await state.addToDraft({ lines: many })).toEqual({ ok: false, problem: "too_many_lines" });
    expect((await state.getDraft()).draft?.lines).toEqual([{ productId: 1, quantity: 9_999 }]);
  });

  it("removes one line, or the whole draft", async () => {
    const state = objectOf(someone());
    await state.addToDraft({ lines: [LINE, { productId: 2, quantity: 1 }] });
    await state.removeLine(1);
    expect((await state.getDraft()).draft?.lines).toEqual([{ productId: 2, quantity: 1 }]);
    expect(await state.removeLine(99)).toEqual({ ok: false, problem: "not_in_draft" });
    expect(await state.clearDraft()).toEqual({ had: true, wasSubmitting: false });
    expect((await state.getDraft()).draft).toBeNull();
    expect(await state.clearDraft()).toEqual({ had: false, wasSubmitting: false });
  });

  it("cannot be edited while it is being submitted, and keeps its id for the retry", async () => {
    const state = objectOf(someone());
    await state.addToDraft({ customerId: 3, lines: [LINE] });
    const first = await state.beginSubmit();
    expect(first.kind).toBe("ready");
    expect(await state.addToDraft({ lines: [LINE] })).toEqual({ ok: false, problem: "submitting" });
    expect(await state.removeLine(1)).toEqual({ ok: false, problem: "submitting" });
    const again = await state.beginSubmit();
    expect(again).toEqual(first.kind === "ready" ? { kind: "ready", draft: { ...first.draft, updatedAt: expect.any(Number) } } : again);

    // A clear refusal from the database unseals it.
    if (first.kind === "ready") await state.releaseSubmit(first.draft.id);
    expect((await state.addToDraft({ lines: [LINE] })).ok).toBe(true);
  });

  it("says what is missing, and remembers the order the last draft became", async () => {
    const state = objectOf(someone());
    expect(await state.beginSubmit()).toEqual({ kind: "empty", lastSubmitted: null });
    await state.addToDraft({ lines: [LINE] });
    expect(await state.beginSubmit()).toEqual({ kind: "incomplete", missing: "customer" });
    await state.addToDraft({ customerId: 3, lines: [LINE] });
    const start = await state.beginSubmit();
    if (start.kind !== "ready") throw new Error("not ready");
    await state.finishSubmit(start.draft.id, "SO-0210");
    expect(await state.beginSubmit()).toEqual({ kind: "empty", lastSubmitted: { orderId: "SO-0210", at: expect.any(Number) } });
  });
});

describe("the alarm: a draft left untouched for 24 hours is deleted", () => {
  // Pretend the draft was last touched `age` ago.
  const age = (state: ReturnType<typeof objectOf>, ms: number) =>
    runInDurableObject(state, (_instance, ctx) => {
      const draft = ctx.storage.kv.get<Draft>("draft");
      if (draft) ctx.storage.kv.put("draft", { ...draft, updatedAt: Date.now() - ms });
      const last = ctx.storage.kv.get<Submitted>("lastSubmitted");
      if (last) ctx.storage.kv.put("lastSubmitted", { ...last, at: Date.now() - ms });
    });
  const alarmTime = (state: ReturnType<typeof objectOf>) => runInDurableObject(state, (_i, ctx) => ctx.storage.getAlarm());

  it("is set 24 hours after the latest change", async () => {
    const state = objectOf(someone());
    const before = Date.now();
    await state.addToDraft({ lines: [LINE] });
    const at = (await alarmTime(state))!;
    expect(at).toBeGreaterThanOrEqual(before + DRAFT_TTL_MS);
    expect(at).toBeLessThanOrEqual(Date.now() + DRAFT_TTL_MS);
  });

  it("deletes a day-old draft and empties the object", async () => {
    const state = objectOf(someone());
    await state.addToDraft({ lines: [LINE] });
    await age(state, DRAFT_TTL_MS + 1);
    expect(await runDurableObjectAlarm(state)).toBe(true);
    expect((await state.getDraft()).draft).toBeNull();
    expect(await alarmTime(state)).toBeNull();
    expect(await runInDurableObject(state, (_i, ctx) => [...ctx.storage.kv.list()].length)).toBe(0);
  });

  it("keeps a draft that was touched since, and sets the alarm again", async () => {
    const state = objectOf(someone());
    await state.addToDraft({ lines: [LINE] });
    await age(state, DRAFT_TTL_MS / 2);
    await runDurableObjectAlarm(state);
    expect((await state.getDraft()).draft?.lines).toEqual([LINE]);
    expect(await alarmTime(state)).not.toBeNull();
    await state.clearDraft();
    await runDurableObjectAlarm(state);
  });

  it("does not reset a user's rate limit", async () => {
    const state = objectOf(someone());
    await state.addToDraft({ lines: [LINE] });
    for (let i = 0; i < WRITE_LIMIT; i++) await state.takeWriteSlot();
    await age(state, DRAFT_TTL_MS + 1);
    await runDurableObjectAlarm(state);
    expect((await state.getDraft()).draft).toBeNull();
    expect((await state.takeWriteSlot()).allowed).toBe(false);
  });
});
