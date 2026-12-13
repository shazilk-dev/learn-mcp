import type { McpServer } from "@modelcontextprotocol/server";
import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import { z } from "zod";
import { subscribed, type Billing } from "./billing";
import type { Confirmations } from "./confirm";
import { METERS, METER_LABEL, PAID_PLANS, money, type PaidPlan } from "./plans";
import { toolError, type ToolHelpers } from "./tool-helpers";
import { WIDGET_URI } from "./widgets";

// Step 20: the two billing tools. Neither counts against the limit (they are how
// a user sees why they were refused), neither takes a company id, and neither
// ever asks for card details: payment happens on Stripe's own page.

const planOut = z.object({ plan: z.string(), title: z.string(), price: z.string(), includes: z.string(), url: z.string() });
const usageOut = z.object({ meter: z.string(), label: z.string(), used: z.number(), limit: z.number() });
const DOWN = "The plan could not be read right now. Please try again in a moment.";

export function registerBillingTools(server: McpServer, billing: Billing, confirm: Confirmations, helpers: ToolHelpers): void {
  const { guarded } = helpers;

  registerAppTool(
    server,
    "get_my_plan",
    {
      _meta: { ui: { resourceUri: WIDGET_URI.myPlan } },
      title: "Show our plan and usage",
      description:
        "Shows the signed-in user's company plan, this month's usage against each limit (tool calls, year-end reports, imported rows) and when the counts start again. " +
        "Use it when the user asks about their plan, limits, usage or quota, after a 'Plan limit' message, and after a payment to see whether the new plan is active. " +
        "It never counts against the limits. In apps that can show screens it opens a PLAN screen.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        plan: z.string(),
        plan_title: z.string(),
        status: z.string(),
        period: z.string(),
        resets_on: z.string(),
        usage: z.array(usageOut),
        upgrade: z.array(planOut).optional(),
        manage_url: z.string().optional(),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async () =>
      guarded("get_my_plan", DOWN, async () => {
        const state = await billing.state();
        const used = await billing.usage();
        const { period, resetsOn } = billing.period();
        const usage = METERS.map((meter) => ({ meter, label: METER_LABEL[meter], used: used[meter], limit: state.limits[meter] }));

        // Only an admin, and only where selling is allowed, gets links.
        const upgrade: z.infer<typeof planOut>[] = [];
        let manage_url: string | undefined;
        if (billing.linksOn && billing.isAdmin) {
          for (const offer of await billing.offers()) {
            if (offer.priceCents <= state.priceCents) continue;
            const url = await billing.upgradeUrl(offer.plan as PaidPlan);
            if (!url) continue;
            const includes = METERS.map((m) => `${offer.limits[m]} ${METER_LABEL[m]}`).join(", ");
            upgrade.push({ plan: offer.plan, title: offer.title, price: `${money(offer.priceCents)} a month`, includes, url });
          }
          if (subscribed(state)) manage_url = await billing.upgradeUrl(state.plan as PaidPlan);
        }

        const text =
          `Plan: ${state.title}${state.status === "none" ? "" : ` (${state.status})`}. Usage for ${period}, counts start again on ${resetsOn}:\n` +
          usage.map((u) => `${u.label}: ${u.used} of ${u.limit}`).join("\n") +
          (upgrade.length
            ? `\nUpgrades (the user pays on Stripe's page, outside this chat):\n` + upgrade.map((o) => `${o.title}, ${o.price}, ${o.includes} a month: ${o.url}`).join("\n")
            : "") +
          (manage_url ? `\nChange or cancel the subscription: ${manage_url}` : "");
        return {
          content: [{ type: "text" as const, text }],
          structuredContent: {
            plan: state.plan,
            plan_title: state.title,
            status: state.status,
            period,
            resets_on: resetsOn,
            usage,
            ...(upgrade.length ? { upgrade } : {}),
            ...(manage_url ? { manage_url } : {}),
          },
        };
      }),
  );

  // A ChatGPT directory listing may not start or promote a subscription
  // (OpenAI's plugin guidelines 5.1), so the tool is not offered at all there.
  if (!billing.linksOn) return;

  server.registerTool(
    "upgrade_plan",
    {
      title: "Upgrade our plan",
      description:
        "Starts moving the signed-in admin's company to the pro or team plan. Company admins only. " +
        "It does NOT charge anything and does NOT change the plan: it gives the user a link to a page outside this chat where they sign in and pay on Stripe. " +
        "Never ask for card details. The plan changes only when Stripe confirms the payment: check with get_my_plan. Use it only when the user asks to upgrade or change the plan.",
      inputSchema: z.object({ plan: z.enum(PAID_PLANS).describe("The plan the user asked for.") }),
      outputSchema: z.object({
        plan: z.string(),
        status: z.enum(["already_on_plan", "open_link", "not_confirmed_yet", "upgraded"]),
        url: z.string().optional(),
      }),
      // It changes nothing by itself and calls no other service: it answers with
      // a link to our own page, which is where Stripe is called.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (args, ctx) =>
      guarded("upgrade_plan", DOWN, async () => {
        const { plan } = args;
        if (!billing.isAdmin) return toolError("403 Forbidden: only company admins can upgrade the plan. Ask an admin of your company.");
        const state = await billing.state();
        const done = (status: "already_on_plan" | "open_link" | "not_confirmed_yet" | "upgraded", text: string, url?: string) => ({
          content: [{ type: "text" as const, text }],
          structuredContent: { plan, status, ...(url ? { url } : {}) },
        });
        const url = (await billing.upgradeUrl(plan))!;
        const title = plan === "pro" ? "Pro" : "Team";
        const step = await confirm.openUrl(ctx, "upgrade_plan", { plan }, {
          url,
          message: `Open Stockroom's billing page to ${state.plan === "free" ? "pay for" : "change to"} the ${title} plan. You sign in there and pay on Stripe's page: card details never go into this chat.`,
        });
        if (step.step === "ask" || step.step === "invalid") return step.result as never;
        // "Accepted" only means the person saw the link. The plan is whatever
        // Stripe's webhook has recorded.
        if (state.plan === plan) return done(step.step === "returned" && step.accepted ? "upgraded" : "already_on_plan", `Your company is on the ${title} plan now.`);
        if (step.step === "returned" && step.accepted) {
          return done("not_confirmed_yet", `The payment is not confirmed yet, so the plan is still ${state.title}. It changes when Stripe confirms it: call get_my_plan in a few seconds.`, url);
        }
        return done("open_link", `Give the user this link. They sign in and pay on Stripe's page, outside this chat: ${url}\nThe plan changes only when Stripe confirms the payment (check with get_my_plan). The link works for 30 minutes.`, url);
      }),
  );
}
