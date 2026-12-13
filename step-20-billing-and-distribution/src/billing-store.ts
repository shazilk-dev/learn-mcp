import type { Db, Query, Row } from "./db";
import { PAID_PLANS, PAID_STATUSES, type PaidPlan, type PlanName, type PlanOffer, type PlanSource, type PlanState } from "./plans";

// ---------------------------------------------------------------------------
// Step 20: the SQL of billing (migration 0020). Every query runs inside the
// company's own transaction (db.forTenant) and filters on org_id, like every
// other company table. The one exception is the webhook's lookup, which is in
// db.ts (companyForStripeRef) because it must set a setting.
// ---------------------------------------------------------------------------

// The company's plan and that plan's limits, in one query. No billing row
// means the free plan.
export const PLAN_STATE_SQL = `
SELECT p.plan, p.title, p.price_cents, p.monthly_calls, p.monthly_reports, p.monthly_import_rows,
       b.status, b.stripe_customer_id, b.stripe_subscription_id
FROM plans p
LEFT JOIN company_billing b ON b.org_id = $1
WHERE p.plan = coalesce(b.plan, 'free')`;

export function planStateFrom(row: Row | undefined): PlanState {
  // Fail closed: without the price list nothing can be allowed.
  if (!row) throw new Error("The plans table has no row for this company's plan");
  return {
    plan: row.plan as PlanName,
    title: String(row.title),
    priceCents: Number(row.price_cents),
    limits: { calls: Number(row.monthly_calls), reports: Number(row.monthly_reports), import_rows: Number(row.monthly_import_rows) },
    status: typeof row.status === "string" ? row.status : "none",
    ...(row.stripe_customer_id ? { customerId: String(row.stripe_customer_id) } : {}),
    ...(row.stripe_subscription_id ? { subscriptionId: String(row.stripe_subscription_id) } : {}),
  };
}

export const PLAN_LIST_SQL = `SELECT plan, title, price_cents, monthly_calls, monthly_reports, monthly_import_rows FROM plans ORDER BY price_cents`;

const offerFrom = (row: Row): PlanOffer => ({
  plan: row.plan as PlanName,
  title: String(row.title),
  priceCents: Number(row.price_cents),
  limits: { calls: Number(row.monthly_calls), reports: Number(row.monthly_reports), import_rows: Number(row.monthly_import_rows) },
});

// Production: the plan as it is in Neon RIGHT NOW. Read on every tool call and
// before every consequential background step, so a cancellation is seen at once.
export const neonPlans = (shared: Db): PlanSource => ({
  state: (orgId) => shared.forTenant(orgId, async (query) => planStateFrom((await query(PLAN_STATE_SQL, [orgId]))[0])),
  list: (orgId) => shared.forTenant(orgId, async (query) => (await query(PLAN_LIST_SQL, [])).map(offerFrom)),
});

export const INSERT_SESSION_SQL = `INSERT INTO checkout_sessions (org_id, session_id, plan, created_by) VALUES ($1, $2, $3, $4) ON CONFLICT (session_id) DO NOTHING`;
export const recordCheckout = (query: Query, orgId: string, sessionId: string, plan: PaidPlan, userId: string) =>
  query(INSERT_SESSION_SQL, [orgId, sessionId, plan, userId]);

// ---- Applying a Stripe event -------------------------------------------------

export const RECORD_EVENT_SQL = `INSERT INTO stripe_events (org_id, event_id, type, created) VALUES ($1, $2, $3, $4) ON CONFLICT (event_id) DO NOTHING RETURNING event_id`;
export const ENSURE_BILLING_SQL = `INSERT INTO company_billing (org_id) VALUES ($1) ON CONFLICT (org_id) DO NOTHING`;
export const LOCK_BILLING_SQL = `SELECT plan, status, stripe_subscription_id, last_event_created FROM company_billing WHERE org_id = $1 FOR UPDATE`;
export const UPDATE_BILLING_SQL = `
UPDATE company_billing
SET plan = $2, status = $3, stripe_customer_id = $4, stripe_subscription_id = $5, last_event_created = $6, updated_at = now()
WHERE org_id = $1`;

// What Stripe says the subscription is NOW (not what the event carried).
export interface Subscription {
  id: string;
  customerId: string;
  status: string;
  // The price's lookup key, e.g. "stockroom_pro_monthly".
  lookupKey: string | null;
}

export const planForLookupKey = (lookupKey: string | null): PaidPlan | undefined =>
  PAID_PLANS.find((plan) => lookupKey === `stockroom_${plan}_monthly`);

export type Applied =
  | { result: "changed"; from: string; to: PlanName; status: string }
  // Nothing was changed, and why.
  | { result: "duplicate" | "stale" | "other_subscription" };

export interface EventToApply {
  id: string;
  type: string;
  created: number;
  // true: a finished Checkout, which may start a NEW subscription for the company.
  startsSubscription: boolean;
}

// Runs inside ONE transaction of the company the lookup found: the event's id is
// stored together with the change it made, so a failure rolls back both and
// Stripe's retry does the work again.
export async function applySubscription(query: Query, orgId: string, event: EventToApply, sub: Subscription): Promise<Applied> {
  const [first] = await query(RECORD_EVENT_SQL, [orgId, event.id, event.type, event.created]);
  if (!first) return { result: "duplicate" };
  await query(ENSURE_BILLING_SQL, [orgId]);
  // FOR UPDATE: two events for one company are applied one after the other.
  const [row] = await query(LOCK_BILLING_SQL, [orgId]);
  // An older event than the one already applied never undoes it.
  if (event.created < Number(row?.last_event_created ?? 0)) return { result: "stale" };
  // A late event about a subscription the company has since replaced.
  if (!event.startsSubscription && row?.stripe_subscription_id && row.stripe_subscription_id !== sub.id) {
    return { result: "other_subscription" };
  }
  const paid = PAID_STATUSES.has(sub.status) ? planForLookupKey(sub.lookupKey) : undefined;
  const plan: PlanName = paid ?? "free";
  await query(UPDATE_BILLING_SQL, [orgId, plan, sub.status, sub.customerId, sub.id, event.created]);
  return { result: "changed", from: String(row?.plan ?? "free"), to: plan, status: sub.status };
}
