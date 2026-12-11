import { z } from "zod";
import { describeDbError } from "./db";
import type { CompanyEventsStub } from "./company-events";
import type { Subscription } from "./subscription-book";
import { matches, secretBytes, signWebhook, WEBHOOK_TIMEOUT_MS } from "./event-rules";
import { eventsAfter, type OutboxRow } from "./events";
import { resolveRoute, type Databases } from "./router";
import { currentRole, type TenantEnvelope } from "./tenant";
import { SERVICE, auditJob } from "./audit";
import { errorType, logLine, tenantLabel, traceCarrier, withSpan, type TraceCarrier } from "./observe";

// ---------------------------------------------------------------------------
// Step 15: getting events from the Neon outbox to webhook subscribers.
//
//   create_order commits (order + event rows)
//     -> sends a small "wake up" message to the events queue (src/event-tools.ts)
//     -> this consumer, a moment later, for the company in the message:
//          for each subscription in the company's CompanyEvents object:
//            is the subscriber STILL a member?   no -> drop the subscription
//            read their events after their cursor (Neon, row-level security)
//            POST each one, signed, in order; move the cursor after each 2xx
//
// Why this never loses an event: the events are already committed in Neon,
// and a cursor only moves after the client said 2xx. A failed POST leaves the
// cursor where it was, and the message is retried (then the next wake-up, from
// the next order, carries on from the same place).
// Why a copy is harmless: every event keeps its eventId, so a client that gets
// the same event twice (a retry after a lost 2xx) can ignore the second.
// ---------------------------------------------------------------------------

// The queue message: ONLY the tenant envelope (and, from step 17, the trace ids
// of whoever sent it). It carries no event data, so a message can't be used to
// inject or change an event.
export const wakeMessage = z.object({
  kind: z.literal("deliver-events"),
  envelope: z.object({ orgId: z.string().min(1), userId: z.string().min(1), requestId: z.string().min(1) }),
  trace: traceCarrier.optional(),
});
export type WakeMessage = z.infer<typeof wakeMessage>;
export const wakeFor = (envelope: TenantEnvelope, trace?: TraceCarrier): WakeMessage => ({ kind: "deliver-events", envelope, ...(trace ? { trace } : {}) });

// fetch, but replaceable in tests.
export type Send = (url: string, init: RequestInit) => Promise<Response>;

export const DLQ_SUFFIX = "-dlq";
const PAGE = 50;
const MAX_PAGES = 4; // at most 200 events per subscription per message; the rest in a follow-up one
const delaySeconds = (attempts: number) => Math.min(30 * 2 ** (attempts - 1), 600);

// One signed POST. Never follows a redirect (SSRF: an approved host must not
// bounce us to a private one) and gives up after 5 seconds.
export async function postSigned(send: Send, url: string, secret: string, webhookId: string, subscriptionId: string, body: string, now = Date.now()) {
  const key = secretBytes(secret);
  if (!key) throw new Error("stored secret is not valid"); // checked at subscribe time; can't happen
  const timestamp = Math.floor(now / 1000);
  const signature = await signWebhook(key, webhookId, timestamp, body);
  // The span carries the subscription, never the URL: a callback URL can hold a token.
  return withSpan("webhook.post", { subscription: subscriptionId }, () =>
    send(url, {
      method: "POST",
      redirect: "manual",
      signal: AbortSignal.timeout(WEBHOOK_TIMEOUT_MS),
      headers: {
        "content-type": "application/json",
        "webhook-id": webhookId,
        "webhook-timestamp": String(timestamp),
        "webhook-signature": signature,
        "x-mcp-subscription-id": subscriptionId,
      },
      body,
    }),
  );
}

// Constant-time text comparison (the challenge is a secret nonce for a moment).
function sameText(a: string, b: string): boolean {
  const x = new TextEncoder().encode(a);
  const y = new TextEncoder().encode(b);
  let diff = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++) diff |= (x[i] ?? 0) ^ (y[i] ?? 0);
  return diff === 0;
}

// The extension's check that a callback URL really wants our events: we POST
// a signed one-time challenge, and the endpoint must echo it back. This stops
// anyone using our server to spam a URL they don't own.
// The answer says only WHICH KIND of failure it was (never the endpoint's
// status, headers or body): otherwise "subscribe" would be a way to probe other
// people's servers.
export type VerifyFailure = "challenge_failed" | "timeout" | "connection_error" | "http_3xx" | "http_4xx" | "http_5xx";
export async function verifyEndpoint(send: Send, url: string, secret: string, subscriptionId: string): Promise<{ ok: true } | { ok: false; reason: VerifyFailure }> {
  const challenge = crypto.randomUUID();
  const body = JSON.stringify({ type: "verification", challenge });
  try {
    const res = await postSigned(send, url, secret, `msg_verification_${crypto.randomUUID()}`, subscriptionId, body);
    const text = (await res.text()).slice(0, 1000);
    if (res.status >= 300 && res.status < 400) return { ok: false, reason: "http_3xx" }; // never followed
    if (res.status >= 400 && res.status < 500) return { ok: false, reason: "http_4xx" };
    if (res.status >= 500) return { ok: false, reason: "http_5xx" };
    let echoed: unknown;
    try {
      echoed = JSON.parse(text);
    } catch {
      echoed = null;
    }
    const answer = (echoed as { challenge?: unknown } | null)?.challenge;
    return typeof answer === "string" && sameText(answer, challenge) ? { ok: true } : { ok: false, reason: "challenge_failed" };
  } catch (error) {
    return { ok: false, reason: (error as Error | null)?.name === "TimeoutError" ? "timeout" : "connection_error" };
  }
}

// What one subscription's delivery ended with.
type Outcome = "done" | "dropped_not_member" | "dropped_gone" | "retry";

async function deliverTo(sub: Subscription, events: OutboxRow[], send: Send, objects: { advance(id: string, seq: number, delivered?: boolean): Promise<void>; failed(id: string, e: string): Promise<void>; drop(id: string): Promise<void> }): Promise<Outcome | "more"> {
  for (const event of events) {
    // Filtered out (e.g. below min_total): skip it, but move past it.
    if (!matches(sub.name, JSON.parse(sub.argsJson) as Record<string, unknown>, event.data)) {
      await objects.advance(sub.id, event.seq, false);
      continue;
    }
    const body = JSON.stringify({ eventId: event.eventId, name: event.name, timestamp: event.timestamp, data: event.data, cursor: event.cursor });
    let status = 0;
    let failure = "connection_refused";
    try {
      // webhook-id = the event's id: the same for every retry (so a receiver can
      // drop a copy), and what ChatGPT's own client expects today.
      const res = await postSigned(send, sub.url, sub.secret, event.eventId, sub.id, body);
      status = res.status;
      await res.body?.cancel();
    } catch (error) {
      status = 0; // timeout or network error
      if ((error as Error | null)?.name === "TimeoutError") failure = "timeout";
    }
    if (status >= 200 && status < 300) {
      await objects.advance(sub.id, event.seq);
      continue;
    }
    // 410 Gone: the client says it will never want these again.
    if (status === 410) {
      await objects.drop(sub.id);
      return "dropped_gone";
    }
    // 413: this one event is too big for them; retrying won't help. Move on.
    if (status === 413) {
      await objects.advance(sub.id, event.seq, false);
      continue;
    }
    // The extension's own words for a failure (deliveryStatus.lastError).
    await objects.failed(sub.id, status >= 500 ? "http_5xx" : status ? "http_4xx" : failure);
    return "retry";
  }
  return events.length === PAGE ? "more" : "done";
}

export interface DeliveryDeps {
  databases: Databases;
  // This company's subscriptions object (named from the company id in the message).
  company: (orgId: string) => CompanyEventsStub;
  send: Send;
}

export async function consumeEvents(batch: MessageBatch, env: Env, deps: DeliveryDeps): Promise<void> {
  const deadLetter = batch.queue.endsWith(DLQ_SUFFIX);
  for (const message of batch.messages) {
    const parsed = wakeMessage.safeParse(message.body);
    if (!parsed.success) {
      logLine("queue_message", { queue: batch.queue, outcome: "bad_message", messageId: message.id });
      message.ack();
      continue;
    }
    const { orgId, requestId } = parsed.data.envelope;
    // No person is behind this run: it acts as its own service identity, and
    // can only ever send a company's events to that company's members.
    const started = Date.now();
    const log = (outcome: string, extra: Record<string, string> = {}) =>
      logLine("queue_message", { tenant: tenantLabel(orgId), requestId, actor: SERVICE.eventDelivery, queue: batch.queue, outcome, attempts: message.attempts, ms: Date.now() - started, ...extra });

    if (deadLetter) {
      // Gave up on this wake-up. Nothing is lost: each subscription's cursor
      // is still before the undelivered events, so the next order's wake-up
      // (or a client's next refresh) carries on from there.
      log("gave_up");
      message.ack();
      continue;
    }

    await withSpan("queue.consume events", { queue: batch.queue, requestId, tenant: tenantLabel(orgId) }, async () => {
    try {
      const { db } = await resolveRoute(orgId, deps.databases, env.SETTINGS_KV);
      const object = deps.company(orgId);
      const objects = {
        advance: (id: string, seq: number, delivered = true) => object.advance(id, seq, delivered),
        failed: (id: string, e: string) => object.failed(id, e),
        drop: (id: string) => object.drop(id),
      };
      let retry = false;
      let more = false;
      for (const sub of await object.subscriptions()) {
        // Authority at run time: is this person STILL in the company? A removed
        // member's subscription ends here, before any event is read for them.
        if (!(await currentRole(env.AUTH_DB, sub.userId, orgId))) {
          await object.drop(sub.id);
          log("dropped_not_member", { subscription: sub.id });
          // Step 16: delivery has no person behind it, so it runs as its own
          // service identity. The row says whose authority had ended.
          await auditJob(db, { orgId, actorKind: "service", actor: SERVICE.eventDelivery, action: "events.drop_subscription", outcome: "stopped_no_authority", requestId, ms: 0 });
          continue;
        }
        let outcome: Outcome | "more" = "more";
        let cursor = sub.cursorSeq;
        for (let page = 0; page < MAX_PAGES && outcome === "more"; page++) {
          const events = await db.forTenant(orgId, (query) => eventsAfter(query, orgId, sub.name, cursor, PAGE));
          if (events.length === 0) {
            outcome = "done";
            break;
          }
          outcome = await deliverTo(sub, events, deps.send, objects);
          cursor = events.at(-1)!.seq;
        }
        if (outcome === "retry") retry = true;
        if (outcome === "more") more = true;
        if (outcome !== "done" && outcome !== "more") log(outcome, { subscription: sub.id });
      }
      if (retry) {
        log("retry_webhook");
        message.retry({ delaySeconds: delaySeconds(message.attempts) });
      } else {
        // A long backlog (more than MAX_PAGES): carry on in a new message
        // instead of waiting for the next order to wake us.
        if (more) await env.EVENTS.send(parsed.data);
        log("delivered");
        message.ack();
      }
    } catch (error) {
      log(`retry_${describeDbError(error)}`, { errorType: errorType(error) });
      message.retry({ delaySeconds: delaySeconds(message.attempts) });
    }
    }, parsed.data.trace);
  }
}
