import type { UsageStore, Taken } from "./usage-meter";
import { METER_LABEL, PAID_STATUSES, money, periodOf, resetsOn, type Meter, type PaidPlan, type PlanOffer, type PlanSource, type PlanState } from "./plans";
import type { TenantContext } from "./tenant";
import type { UpgradeLinks } from "./upgrade-link";

// ---------------------------------------------------------------------------
// Step 20: what ONE signed-in person's company may do. Built once per request,
// from the verified token's company (never from tool input).
//
// The server decides here, on every call. The model and the widgets only ever
// see the answer: hiding a button would stop nobody.
// ---------------------------------------------------------------------------

export interface BillingDeps {
  plans: PlanSource;
  usage: UsageStore;
  links: UpgradeLinks;
  // false for a ChatGPT directory listing, which may not sell or promote a
  // subscription: the limits stay, the upgrade links go.
  linksOn: boolean;
  now?: () => Date;
}

export interface Billing {
  linksOn: boolean;
  isAdmin: boolean;
  // The plan, read once per request.
  state(): Promise<PlanState>;
  offers(): Promise<PlanOffer[]>;
  // Counts `amount` against this month's limit of the company's plan, or refuses.
  take(meter: Meter, amount: number, key?: string): Promise<Taken>;
  release(meter: Meter, key: string): Promise<void>;
  usage(): Promise<Record<Meter, number>>;
  period(): { period: string; resetsOn: string };
  // A link to our own upgrade page, or undefined when this person can't use it.
  upgradeUrl(plan: PaidPlan): Promise<string | undefined>;
  // The message for a refused call: what happened, when it resets, what to do.
  refusal(meter: Meter, used: number): Promise<string>;
}

export const subscribed = (state: PlanState) => state.subscriptionId !== undefined && PAID_STATUSES.has(state.status) && state.plan !== "free";

export function companyBilling(who: TenantContext, deps: BillingDeps): Billing {
  const now = deps.now ?? (() => new Date());
  const isAdmin = who.role === "admin";
  let read: Promise<PlanState> | undefined;
  const state = () => (read ??= deps.plans.state(who.orgId));
  const period = () => ({ period: periodOf(now()), resetsOn: resetsOn(now()) });

  const billing: Billing = {
    linksOn: deps.linksOn,
    isAdmin,
    state,
    offers: () => deps.plans.list(who.orgId),
    async take(meter, amount, key) {
      const { limits } = await state();
      return deps.usage.take(period().period, meter, amount, limits[meter], key);
    },
    async release(meter, key) {
      await deps.usage.release(period().period, meter, key);
    },
    usage: async () => deps.usage.usage(period().period),
    period,
    async upgradeUrl(plan) {
      return deps.linksOn && isAdmin ? deps.links.url(who, plan) : undefined;
    },
    async refusal(meter, used) {
      const { title, plan, limits, priceCents } = await state();
      const limit = limits[meter];
      const what =
        limit === 0
          ? `${METER_LABEL[meter]} are not included in your company's ${title} plan.`
          : `your company's ${title} plan includes ${limit} ${METER_LABEL[meter]} a month and ${used} are used.` +
            ` The count starts again on ${period().resetsOn}.`;
      const head = `Plan limit: ${what} Nothing was done, and calling again will give the same answer.`;
      if (!deps.linksOn) return `${head} A different plan is needed for more.`;
      if (!isAdmin) return `${head} Tell the user that a company admin can upgrade the plan.`;
      const next = (await deps.plans.list(who.orgId)).find((o) => o.priceCents > priceCents && o.limits[meter] > limit);
      if (!next || plan === "team") return `${head} This is the largest plan: tell the user to wait for the reset or contact support.`;
      return (
        `${head} The ${next.title} plan (${money(next.priceCents)} a month) includes ${next.limits[meter]}. ` +
        `Tell the user they can upgrade here, on a page outside this chat: ${await billing.upgradeUrl(next.plan as PaidPlan)}`
      );
    },
  };
  return billing;
}
