import { MAX_SUBSCRIPTIONS_PER_COMPANY, MAX_SUBSCRIPTIONS_PER_USER, type EventName } from "./event-rules";

// The rules of one company's webhook subscriptions, over a small key-value
// store. The CompanyEvents Durable Object (company-events.ts) gives it the
// object's own storage; tests give it a Map. No Cloudflare imports here.

export interface Subscription {
  id: string;
  userId: string;
  name: EventName;
  // The filter, as JSON text (the Durable Object's answers must be plain data).
  argsJson: string;
  url: string;
  secret: string; // whsec_..., given by the client; only ever used to sign
  createdAt: number;
  expiresAt: number;
  // The last event number delivered (or skipped by a filter): the next
  // delivery starts after it, in order.
  cursorSeq: number;
  lastDeliveryAt: number | null;
  lastError: string | null;
}

// What a caller may see about a subscription: never the secret.
export type SubscriptionView = Omit<Subscription, "secret">;
const view = ({ secret: _secret, ...rest }: Subscription): SubscriptionView => rest;

export type SaveResult = { ok: true; subscription: SubscriptionView; refreshed: boolean } | { ok: false; problem: "user_limit" | "company_limit" };

const KEY = (id: string) => `sub:${id}`;
const VERIFIED = (userId: string, url: string) => `verified:${userId}:${url}`;

// The part of Durable Object storage (ctx.storage.kv) the book uses. A Map
// stands in for it in the plain-Node SQL tests.
export interface KvLike {
  get<T>(key: string): T | undefined;
  put(key: string, value: unknown): void;
  delete(key: string): boolean | void;
  list<T>(options: { prefix: string }): Iterable<[string, T]>;
}

export class SubscriptionBook {
  constructor(private readonly kv: KvLike) {}

  // Every live subscription. An expired one is deleted on the way (nobody
  // refreshed it, so nobody is listening any more).
  private live(now: number): Subscription[] {
    const all: Subscription[] = [];
    for (const [key, sub] of this.kv.list<Subscription>({ prefix: "sub:" })) {
      if (sub.expiresAt <= now) this.kv.delete(key);
      else all.push(sub);
    }
    return all;
  }

  // Creates the subscription, or REFRESHES it if the same user already has
  // the same one (same id): a new expiry and secret, but the cursor is kept,
  // so a refresh never re-sends or skips anything.
  save(input: Omit<Subscription, "createdAt" | "lastDeliveryAt" | "lastError">, now: number = Date.now()): SaveResult {
    const existing = this.kv.get<Subscription>(KEY(input.id));
    if (existing && existing.expiresAt > now) {
      const refreshed = { ...existing, secret: input.secret, expiresAt: input.expiresAt };
      this.kv.put(KEY(input.id), refreshed);
      return { ok: true, subscription: view(refreshed), refreshed: true };
    }
    const live = this.live(now);
    if (live.filter((s) => s.userId === input.userId).length >= MAX_SUBSCRIPTIONS_PER_USER) return { ok: false, problem: "user_limit" };
    if (live.length >= MAX_SUBSCRIPTIONS_PER_COMPANY) return { ok: false, problem: "company_limit" };
    const sub: Subscription = { ...input, createdAt: now, lastDeliveryAt: null, lastError: null };
    this.kv.put(KEY(input.id), sub);
    return { ok: true, subscription: view(sub), refreshed: false };
  }

  // Only the user who made it can remove it (the id is derived from them, so
  // another user's call simply names a different id). Idempotent.
  remove(id: string, userId: string): boolean {
    const sub = this.kv.get<Subscription>(KEY(id));
    if (!sub || sub.userId !== userId) return false;
    this.kv.delete(KEY(id));
    return true;
  }

  // Used by delivery when a subscriber is no longer in the company, or the
  // endpoint says it is gone (HTTP 410). No user check: no person is behind it.
  drop(id: string): void {
    this.kv.delete(KEY(id));
  }

  // For delivery only (it needs the secret to sign). Never returned to a client.
  subscriptions(now: number = Date.now()): Subscription[] {
    return this.live(now);
  }

  mine(userId: string, now: number = Date.now()): SubscriptionView[] {
    return this.live(now).filter((s) => s.userId === userId).map(view);
  }

  // Moves the cursor FORWARD only: two deliveries racing can never move it back.
  // `delivered` is false for an event we skipped (filtered or too big): the
  // cursor moves, but deliveryStatus must not claim a delivery.
  advance(id: string, seq: number, delivered = true, at: number = Date.now()): void {
    const sub = this.kv.get<Subscription>(KEY(id));
    if (!sub || seq <= sub.cursorSeq) return;
    this.kv.put(KEY(id), { ...sub, cursorSeq: seq, ...(delivered ? { lastDeliveryAt: at, lastError: null } : {}) });
  }

  failed(id: string, error: string): void {
    const sub = this.kv.get<Subscription>(KEY(id));
    if (sub) this.kv.put(KEY(id), { ...sub, lastError: error.slice(0, 200) });
  }

  // A callback URL that already answered our challenge for this user is not
  // challenged again on every refresh.
  isVerified(userId: string, url: string): boolean {
    return this.kv.get<boolean>(VERIFIED(userId, url)) === true;
  }
  markVerified(userId: string, url: string): void {
    this.kv.put(VERIFIED(userId, url), true);
  }
}

