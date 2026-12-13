// Step 20: the rules about plans and limits that need no database and no
// network, so every one of them is easy to test.

export type PlanName = "free" | "pro" | "team";
export const PAID_PLANS = ["pro", "team"] as const;
export type PaidPlan = (typeof PAID_PLANS)[number];

// What is counted per company per month.
export const METERS = ["calls", "reports", "import_rows"] as const;
export type Meter = (typeof METERS)[number];
export const METER_LABEL: Record<Meter, string> = { calls: "tool calls", reports: "year-end reports", import_rows: "imported rows" };

export interface PlanState {
  plan: PlanName;
  title: string;
  priceCents: number;
  limits: Record<Meter, number>;
  // Stripe's subscription status, or "none".
  status: string;
  customerId?: string;
  subscriptionId?: string;
}

// A plan as it is offered for sale.
export interface PlanOffer {
  plan: PlanName;
  title: string;
  priceCents: number;
  limits: Record<Meter, number>;
}

// Where plans are read from. Production: Neon (billing-store.ts).
export interface PlanSource {
  state(orgId: string): Promise<PlanState>;
  list(orgId: string): Promise<PlanOffer[]>;
}

// Subscription statuses that count as paid. "past_due" stays on the paid plan
// while Stripe retries the card; after that Stripe moves it to canceled/unpaid.
export const PAID_STATUSES = new Set(["active", "trialing", "past_due"]);

// These still work when the limit is reached: they are how a user sees why, and
// fixes it. None of them reads business data.
export const UNMETERED_TOOLS = new Set(["get_my_plan", "upgrade_plan", "list_my_companies"]);

// An action that uses at least this share of a monthly limit asks first.
export const CONFIRM_SHARE = 0.1;
export const isLargeShare = (amount: number, limit: number) => limit > 0 && amount / limit >= CONFIRM_SHARE;

// A usage period is a calendar month, in UTC: "2026-12".
export const periodOf = (now: Date) => `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, "0")}`;
// The day the counters start again: "2027-01-01".
export const resetsOn = (now: Date) => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)).toISOString().slice(0, 10);

export const money = (cents: number) => `$${(cents / 100).toFixed(cents % 100 === 0 ? 0 : 2)}`;
