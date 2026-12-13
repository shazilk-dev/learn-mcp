// Step 20: billing for suites that are about something else, and an in-memory
// usage counter for suites that run in plain Node (no Durable Objects there).
import { companyBilling, type Billing } from "../src/billing";
import { METERS, type Meter, type PlanSource, type PlanState } from "../src/plans";
import type { TenantContext } from "../src/tenant";
import { upgradeLinks } from "../src/upgrade-link";
import type { Taken, UsageStore } from "../src/usage-meter";

export const planState = (plan: PlanState["plan"], limits: Record<Meter, number>, extra: Partial<PlanState> = {}): PlanState => ({
  plan,
  title: plan === "free" ? "Free" : plan === "pro" ? "Pro" : "Team",
  priceCents: plan === "free" ? 0 : plan === "pro" ? 2900 : 9900,
  limits,
  status: plan === "free" ? "none" : "active",
  ...extra,
});

export const PLAN_LIMITS = {
  free: { calls: 30, reports: 0, import_rows: 0 },
  pro: { calls: 2000, reports: 10, import_rows: 2000 },
  team: { calls: 10000, reports: 50, import_rows: 20000 },
} as const;

export const fixedPlans = (state: () => PlanState): PlanSource => ({
  state: async () => state(),
  list: async () => (["free", "pro", "team"] as const).map((p) => planState(p, { ...PLAN_LIMITS[p] })),
});

export function memoryUsage(): UsageStore {
  const used = new Map<string, number>();
  const keys = new Map<string, number>();
  const get = (period: string, meter: Meter) => used.get(`${period}:${meter}`) ?? 0;
  return {
    take(period, meter, amount, limit, key): Taken {
      const name = key === undefined ? undefined : `${period}:${meter}:${key}`;
      if (name && keys.has(name)) return { allowed: true, used: get(period, meter), limit };
      if (get(period, meter) + amount > limit) return { allowed: false, used: get(period, meter), limit };
      used.set(`${period}:${meter}`, get(period, meter) + amount);
      if (name) keys.set(name, amount);
      return { allowed: true, used: get(period, meter), limit };
    },
    release(period, meter, key) {
      const amount = keys.get(`${period}:${meter}:${key}`);
      if (amount === undefined) return;
      keys.delete(`${period}:${meter}:${key}`);
      used.set(`${period}:${meter}`, get(period, meter) - amount);
    },
    usage: (period) => Object.fromEntries(METERS.map((m) => [m, get(period, m)])) as Record<Meter, number>,
  };
}

// Limits so large that a suite about something else never meets one.
const NO_LIMIT = { calls: 1_000_000, reports: 1_000_000, import_rows: 1_000_000 };
export const openBilling = (who: TenantContext): Billing =>
  companyBilling(who, {
    plans: fixedPlans(() => planState("team", NO_LIMIT)),
    usage: memoryUsage(),
    links: upgradeLinks("test-link-secret-test-link-secret-0123456789", "https://example.com"),
    linksOn: true,
  });
