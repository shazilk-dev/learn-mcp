import { writeAudit } from "./audit";
import type { Auth } from "./auth";
import { subscribed } from "./billing";
import { recordCheckout } from "./billing-store";
import type { SharedDb } from "./db";
import { PRIVACY, TERMS } from "./legal";
import { errorType, logLine, tenantLabel } from "./observe";
import { escapeHtml, page } from "./pages";
import { PAID_PLANS, money, type PaidPlan, type PlanSource } from "./plans";
import type { PaymentGateway } from "./stripe-gateway";
import { currentRole } from "./tenant";
import type { LinkFor, UpgradeLinks } from "./upgrade-link";

// ---------------------------------------------------------------------------
// Step 20: the web pages of billing, outside any chat. The upgrade page is
// where a link from a tool lands. Before it talks to Stripe it checks, in this
// order: the link is ours and fresh, the person is SIGNED IN, it is the same
// person the link was made for, and they are an admin of that company NOW.
// Only then is a Checkout session created, and recorded against the company.
// ---------------------------------------------------------------------------

export interface BillingPageDeps {
  auth: () => Auth;
  authDb: D1Database;
  links: UpgradeLinks;
  plans: PlanSource;
  db: SharedDb;
  gateway: PaymentGateway;
  baseUrl: string;
}

// The browser may follow the form's redirect to Stripe's two hosted pages.
const STRIPE_PAGES = "https://checkout.stripe.com https://billing.stripe.com";

const say = (title: string, text: string, status = 200) => page(title, `<h1>${escapeHtml(title)}</h1><p>${escapeHtml(text)}</p>`, "", { status });

const legalPage = (title: string, sections: [string, string][]) =>
  page(title, `<h1>${title}</h1>` + sections.map(([h, t]) => `<h2>${escapeHtml(h)}</h2><p>${escapeHtml(t)}</p>`).join(""), "", { wide: true });

export function staticBillingPage(path: string): Response | undefined {
  if (path === "/privacy") return legalPage("Privacy policy", PRIVACY);
  if (path === "/terms") return legalPage("Terms of use", TERMS);
  if (path === "/billing/done") return say("Thank you", "Stripe has your payment (test mode). Your plan changes as soon as Stripe confirms it, usually within seconds. Go back to your chat and ask to see your plan.");
  if (path === "/billing/cancelled") return say("Nothing was charged", "You left Stripe's page before paying. Your plan has not changed.");
  return undefined;
}

// Signs in on this page, then reloads it so the checks run again.
const signInForm = () =>
  page(
    "Sign in to manage billing",
    `<h1>Sign in to manage billing</h1><p class="muted">Use the account you connected to the chat app.</p>
<form id="f"><input id="email" type="email" placeholder="Email" required autocomplete="email">
<input id="password" type="password" placeholder="Password" required autocomplete="current-password"><button type="submit">Sign in</button></form>`,
    `
const f=document.getElementById('f'),msg=document.getElementById('msg');
f.addEventListener('submit',async(e)=>{
  e.preventDefault(); msg.textContent='';
  const r=await fetch('/api/auth/sign-in/email',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({email:email.value,password:password.value})});
  if(r.ok) location.reload(); else { const j=await r.json().catch(()=>({})); msg.textContent=j.message||'Could not sign in.'; }
});`,
  );

const otherAccount = () =>
  page(
    "Made for another account",
    `<h1>This link was made for another account</h1><p>You are signed in as someone else, so nothing was done. Sign out, then sign in with the account you use in the chat app.</p><button id="out">Sign out</button>`,
    `document.getElementById('out').onclick=async()=>{await fetch('/api/auth/sign-out',{method:'POST',headers:{'content-type':'application/json'},body:'{}'});location.reload();};`,
    { status: 403 },
  );

// Who is this, and may they buy for the company in the link? A Response = no.
async function allowed(request: Request, url: URL, deps: BillingPageDeps): Promise<{ link: LinkFor; plan: PaidPlan } | Response> {
  const plan = PAID_PLANS.find((p) => p === url.searchParams.get("plan"));
  const link = await deps.links.read(url.searchParams.get("t") ?? "");
  if (!plan || !link) return say("This link has expired", "Ask your assistant for a new upgrade link.", 400);
  const session = await deps.auth().api.getSession({ headers: request.headers });
  if (!session) return signInForm();
  if (session.user.id !== link.userId) return otherAccount();
  if ((await currentRole(deps.authDb, link.userId, link.orgId)) !== "admin") {
    return say("Admins only", "Only a company admin can change the plan. Nothing was done.", 403);
  }
  return { link, plan };
}

export async function upgradePage(request: Request, deps: BillingPageDeps): Promise<Response> {
  const url = new URL(request.url);
  if (request.method !== "GET" && request.method !== "POST") return say("Not allowed", "Use the link from your assistant.", 405);
  // A form posted from another website is refused (the session cookie is also SameSite=Lax).
  if (request.method === "POST" && request.headers.get("origin") !== new URL(deps.baseUrl).origin) {
    return say("Not allowed", "This request did not come from this page. Nothing was done.", 403);
  }
  const ok = await allowed(request, url, deps);
  if (ok instanceof Response) return ok;
  const { link, plan } = ok;

  try {
    const state = await deps.plans.state(link.orgId);
    const offer = (await deps.plans.list(link.orgId)).find((o) => o.plan === plan);
    if (!offer) return say("Not available", "That plan is not offered.", 404);
    const hasSubscription = subscribed(state) && state.customerId !== undefined;

    if (request.method === "GET") {
      const company = await deps.authDb.prepare("SELECT name FROM organization WHERE id = ?").bind(link.orgId).first<{ name: string }>();
      // The company's name is text a person typed: escaped before it becomes HTML.
      const name = escapeHtml(company?.name ?? "your company");
      const body = hasSubscription
        ? `<h1>Change the plan for ${name}</h1><p>Current plan: <b>${escapeHtml(state.title)}</b>. Change or cancel it on Stripe's page.</p><form method="post"><button type="submit">Manage subscription on Stripe</button></form>`
        : `<h1>${escapeHtml(offer.title)} plan for ${name}</h1><p><b>${money(offer.priceCents)} a month</b>: ${offer.limits.calls} tool calls, ${offer.limits.reports} year-end reports and ${offer.limits.import_rows} imported rows a month.</p>
<p class="muted">Test mode: no real money is taken.</p><form method="post"><button type="submit">Continue to Stripe</button></form>`;
      return page("Upgrade", body, "", { formAction: STRIPE_PAGES });
    }

    let target: string;
    if (hasSubscription) {
      // One subscription per company: changes go through Stripe's portal.
      target = await deps.gateway.createPortal(state.customerId!, `${deps.baseUrl}/billing/done`);
    } else {
      const checkout = await deps.gateway.createCheckout({
        plan,
        ...(state.customerId ? { customerId: state.customerId } : {}),
        successUrl: `${deps.baseUrl}/billing/done`,
        cancelUrl: `${deps.baseUrl}/billing/cancelled`,
        // A double click within ten minutes gets the same session.
        idempotencyKey: `checkout:${link.orgId}:${plan}:${state.subscriptionId ?? "new"}:${Math.floor(Date.now() / 600_000)}`,
      });
      // Recorded BEFORE the person can pay, so the webhook always finds it.
      await deps.db.forTenant(link.orgId, async (query) => {
        await recordCheckout(query, link.orgId, checkout.id, plan, link.userId);
        await writeAudit(query, { orgId: link.orgId, actorKind: "user", actor: link.userId, action: "billing.checkout", outcome: "ok", requestId: crypto.randomUUID(), ms: 0 });
      });
      target = checkout.url;
    }
    return new Response(null, { status: 303, headers: { location: target, "cache-control": "no-store" } });
  } catch (error) {
    logLine("problem", { problem: "upgrade_page_failed", tenant: tenantLabel(link.orgId), errorType: errorType(error) });
    return say("Something went wrong", "Billing could not be reached, and nothing was charged. Please try again in a minute.", 502);
  }
}
