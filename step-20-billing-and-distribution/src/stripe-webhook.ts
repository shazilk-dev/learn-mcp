import { writeAudit, SERVICE } from "./audit";
import { applySubscription, type Applied } from "./billing-store";
import { describeDbError, type SharedDb } from "./db";
import { errorType, logLine, tenantLabel } from "./observe";
import type { PaymentEvent, PaymentGateway } from "./stripe-gateway";

// ---------------------------------------------------------------------------
// Step 20: POST /stripe/webhook. The only way a company's plan changes.
//
// Nobody is signed in here, so everything is proved another way:
//   1. the SIGNATURE, over the raw bytes, proves Stripe sent it;
//   2. the COMPANY comes from our own record of the Checkout session or
//      subscription id, never from metadata or anything a client sent;
//   3. the PLAN comes from what Stripe says the subscription is NOW, because
//      Stripe does not promise to deliver events in order;
//   4. the event id is stored with the change, so a repeat does nothing, and an
//      older event never undoes a newer one.
//
// Answers: 2xx = handled, or nothing to do. Anything else makes Stripe retry.
// ---------------------------------------------------------------------------

const MAX_BODY_BYTES = 256 * 1024;
const CHECKOUT_DONE = "checkout.session.completed";
export const HANDLED = new Set([CHECKOUT_DONE, "customer.subscription.created", "customer.subscription.updated", "customer.subscription.deleted", "customer.subscription.paused", "customer.subscription.resumed"]);

const answer = (status: number, result: string) => new Response(JSON.stringify({ result }), { status, headers: { "content-type": "application/json" } });

export async function handleStripeWebhook(request: Request, deps: { gateway: PaymentGateway; db: SharedDb }): Promise<Response> {
  if (request.method !== "POST") return answer(405, "use_post");
  const signature = request.headers.get("stripe-signature");
  if (!signature) return answer(400, "unsigned");
  if (Number(request.headers.get("content-length") ?? 0) > MAX_BODY_BYTES) return answer(413, "too_large");
  // The RAW text: parsing and re-printing it would change the bytes Stripe signed.
  const rawBody = await request.text();
  if (rawBody.length > MAX_BODY_BYTES) return answer(413, "too_large");

  let event: PaymentEvent;
  try {
    event = await deps.gateway.readEvent(rawBody, signature);
  } catch (error) {
    logLine("problem", { problem: "webhook_bad_signature", errorType: errorType(error) });
    return answer(400, "bad_signature");
  }
  // This step is test mode only (stripe-gateway.ts).
  if (event.livemode) return answer(400, "live_event_refused");
  if (!HANDLED.has(event.type)) return answer(200, "ignored_type");

  const started = Date.now();
  const startsSubscription = event.type === CHECKOUT_DONE;
  const subscriptionId = startsSubscription ? event.subscriptionId : event.objectId;
  const log = (result: string, orgId?: string) =>
    logLine("operation", { name: "stripe_webhook", type: event.type, eventId: event.id, outcome: result, ...(orgId ? { tenant: tenantLabel(orgId) } : {}), ms: Date.now() - started });

  try {
    // A finished Checkout is found by the session we recorded; a later change by
    // the subscription that Checkout started.
    const orgId = await deps.db.companyForStripeRef(event.objectId);
    if (!orgId || !subscriptionId) {
      // Not one of ours (or a subscription event that arrived before its
      // Checkout: that event will read the subscription's current state).
      log("unknown_reference");
      return answer(200, "unknown_reference");
    }
    const sub = await deps.gateway.getSubscription(subscriptionId);
    const applied: Applied = await deps.db.forTenant(orgId, async (query) => {
      const result = await applySubscription(query, orgId, { id: event.id, type: event.type, created: event.created, startsSubscription }, sub);
      if (result.result === "changed") {
        await writeAudit(query, { orgId, actorKind: "service", actor: SERVICE.stripeWebhook, action: "billing.plan_change", outcome: "ok", requestId: event.id, ms: Date.now() - started });
      }
      return result;
    });
    log(applied.result === "changed" ? `plan_${applied.to}_${applied.status}` : applied.result, orgId);
    return answer(200, applied.result);
  } catch (error) {
    // Nothing was committed, so Stripe's retry can safely do it again.
    logLine("problem", { problem: `webhook_failed_${describeDbError(error)}`, eventId: event.id, errorType: errorType(error) });
    return answer(500, "try_again");
  }
}
