import { DurableObject } from "cloudflare:workers";
import { SubscriptionBook, type SaveResult, type Subscription, type SubscriptionView } from "./subscription-book";
import { tenantCompanyObjectName, type TenantContext } from "./tenant";

export type { SaveResult, Subscription, SubscriptionView };

// ---------------------------------------------------------------------------
// Step 15: ONE CompanyEvents object per company holds that company's webhook
// subscriptions (named org:<orgId>:events, from the verified company id).
//
// Why per COMPANY and not in each user's UserState (step 11):
//   * both our events are company-wide. With per-user objects, every new order
//     would have to find and wake every subscribed user's object; here the
//     delivery reads ONE object and fans out from it.
//   * the cost: this object holds every member's subscriptions, so each entry
//     records its user, and delivery re-checks that user's membership
//     (src/event-delivery.ts) before sending them anything.
// Why a Durable Object and not Neon or KV: subscriptions hold the client's
// signing SECRET (Neon is for business records; we keep secrets out of it) and
// change on every delivery (the cursor). KV could be a minute stale; this
// object is strongly consistent and runs one call at a time.
//
// Events themselves are NOT stored here: they live in the Neon outbox, which
// is the source of truth. A subscription only remembers how far it got.
// ---------------------------------------------------------------------------

export class CompanyEvents extends DurableObject<Env> {
  private readonly book = new SubscriptionBook(this.ctx.storage.kv);

  save(input: Parameters<SubscriptionBook["save"]>[0], now?: number): SaveResult {
    return this.book.save(input, now);
  }
  remove(id: string, userId: string): boolean {
    return this.book.remove(id, userId);
  }
  drop(id: string): void {
    this.book.drop(id);
  }
  // For delivery only (it needs the secret to sign). Never returned to a client.
  subscriptions(now?: number): Subscription[] {
    return this.book.subscriptions(now);
  }
  mine(userId: string, now?: number): SubscriptionView[] {
    return this.book.mine(userId, now);
  }
  advance(id: string, seq: number, delivered?: boolean, at?: number): void {
    this.book.advance(id, seq, delivered, at);
  }
  failed(id: string, error: string): void {
    this.book.failed(id, error);
  }
  isVerified(userId: string, url: string): boolean {
    return this.book.isVerified(userId, url);
  }
  markVerified(userId: string, url: string): void {
    this.book.markVerified(userId, url);
  }
}

// The ONLY way to reach a company's object: named from the verified company id.
export function companyEventsFor(namespace: DurableObjectNamespace<CompanyEvents>, who: Pick<TenantContext, "orgId">) {
  return namespace.getByName(tenantCompanyObjectName(who));
}
export type CompanyEventsStub = ReturnType<typeof companyEventsFor>;
