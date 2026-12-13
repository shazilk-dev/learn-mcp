import Stripe from "stripe";
import type { Subscription } from "./billing-store";
import type { PaidPlan } from "./plans";

// ---------------------------------------------------------------------------
// Step 20: the ONE file that talks to Stripe. Everything else uses the small
// PaymentGateway interface, so the tests run without a Stripe account.
//
// TEST MODE ONLY. A live key is refused here, and a live event is refused by
// the webhook, so no code path in this step can move real money.
// ---------------------------------------------------------------------------

export interface Checkout {
  id: string;
  url: string;
}

export interface CheckoutRequest {
  plan: PaidPlan;
  // The company's Stripe customer, if it has one (from our database).
  customerId?: string;
  successUrl: string;
  cancelUrl: string;
  // Two identical requests (a double click) get the SAME session.
  idempotencyKey: string;
}

// The few things we need from an event whose signature has been checked.
export interface PaymentEvent {
  id: string;
  type: string;
  created: number;
  livemode: boolean;
  // The Checkout session's or the subscription's own id.
  objectId: string;
  // For a finished Checkout: the subscription it started.
  subscriptionId?: string;
}

export interface PaymentGateway {
  createCheckout(request: CheckoutRequest): Promise<Checkout>;
  createPortal(customerId: string, returnUrl: string): Promise<string>;
  getSubscription(id: string): Promise<Subscription>;
  // Throws unless `rawBody` was signed by Stripe with our webhook secret.
  readEvent(rawBody: string, signature: string): Promise<PaymentEvent>;
}

export const lookupKeyFor = (plan: PaidPlan) => `stockroom_${plan}_monthly`;

const idOf = (value: string | { id: string } | null | undefined) => (typeof value === "string" ? value : value?.id);

export function stripeGateway(secretKey: string, webhookSecret: string): PaymentGateway {
  // Built on first use, so a server without Stripe keys still serves everything
  // else and says clearly why billing is unavailable.
  let client: Stripe | undefined;
  const stripe = () => {
    if (!/^(sk|rk)_test_/.test(secretKey)) throw new Error("STRIPE_SECRET_KEY must be a Stripe TEST mode key (sk_test_ or rk_test_)");
    // Workers have fetch, not Node's http module.
    return (client ??= new Stripe(secretKey, { httpClient: Stripe.createFetchHttpClient(), maxNetworkRetries: 1, timeout: 10_000 }));
  };

  return {
    async createCheckout({ plan, customerId, successUrl, cancelUrl, idempotencyKey }) {
      const prices = await stripe().prices.list({ lookup_keys: [lookupKeyFor(plan)], active: true, limit: 1 });
      const price = prices.data[0];
      if (!price) throw new Error(`Stripe has no price with lookup key ${lookupKeyFor(plan)}: run npm run stripe:setup`);
      const session = await stripe().checkout.sessions.create(
        {
          mode: "subscription",
          line_items: [{ price: price.id, quantity: 1 }],
          success_url: successUrl,
          cancel_url: cancelUrl,
          ...(customerId ? { customer: customerId } : {}),
          // No company id in metadata on purpose: the company comes from our own
          // record of this session, so there is nothing here to trust or forge.
        },
        { idempotencyKey },
      );
      if (!session.url) throw new Error("Stripe returned a session without a URL");
      return { id: session.id, url: session.url };
    },

    async createPortal(customerId, returnUrl) {
      return (await stripe().billingPortal.sessions.create({ customer: customerId, return_url: returnUrl })).url;
    },

    async getSubscription(id) {
      const sub = await stripe().subscriptions.retrieve(id);
      return { id: sub.id, customerId: idOf(sub.customer) ?? "", status: sub.status, lookupKey: sub.items.data[0]?.price.lookup_key ?? null };
    },

    async readEvent(rawBody, signature) {
      // Async with Web Crypto: the synchronous version needs Node's crypto.
      // Checks the HMAC of the exact bytes and that the timestamp is recent.
      const event = await Stripe.webhooks.constructEventAsync(rawBody, signature, webhookSecret, undefined, Stripe.createSubtleCryptoProvider());
      const object = event.data.object as { id?: string; subscription?: string | { id: string } | null };
      const subscriptionId = idOf(object.subscription);
      return {
        id: event.id,
        type: event.type,
        created: event.created,
        livemode: event.livemode,
        objectId: String(object.id ?? ""),
        ...(subscriptionId ? { subscriptionId } : {}),
      };
    },
  };
}
