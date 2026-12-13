import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type { ReportRuns } from "../src/report-tools";
import { handle } from "../src/index";
import type { Send } from "../src/event-delivery";
import { fake, fakeDatabases } from "./fake-db";
import { planStateFrom } from "../src/billing-store";
import type { PlanSource } from "../src/plans";
import type { PaymentGateway } from "../src/stripe-gateway";

export const testPlans: PlanSource = {
  state: async (orgId) => planStateFrom(fake.plan(orgId)[0]),
  list: async () => [],
};

// Sends a request to the Worker with the recording fake database plugged in
// (see fake-db.ts). Sign-in and tokens still use the real local D1.
export async function fetchWorker(url: string, init: RequestInit, overrides: { reports?: unknown; send?: Send; plans?: PlanSource; gateway?: PaymentGateway; vars?: { UPGRADE_LINKS?: "on" | "off" } } = {}): Promise<Response> {
  const ctx = createExecutionContext();
  // Messages are recorded, not delivered: the consumer is tested on its own
  // (test/imports.test.ts), where the test decides when a batch arrives.
  const imports = { sendBatch: async (messages: { body: unknown }[]) => {
    if (fake.sendFails) throw new Error("queue unavailable");
    fake.sent.push(...messages.map((m) => m.body));
  } };
  // Step 13: report runs are recorded too, not started. The real Workflow is
  // tested in test/reports.test.ts, which passes the real binding.
  const reports = {
    create: async (options: { id: string; params: unknown }) => void fake.runs.push(options),
    get: async (id: string) => ({
      status: async () => ({ status: "waiting" }),
      sendEvent: async (event: unknown) => void fake.events.push({ id, event }),
      // Step 14: a cancelled task stops its run; recorded as an event too.
      terminate: async () => void fake.events.push({ id, event: "terminate" }),
    }),
  };
  // Step 15: wake-ups for the event delivery are recorded, not delivered (the
  // consumer is tested in test/events.test.ts), and webhooks go to a fake.
  const events = { send: async (message: unknown) => {
    if (fake.eventQueueFails) throw new Error("queue unavailable");
    fake.wakes.push(message);
  } };
  const res = await handle(
    new Request(url, init),
    { ...env, ...overrides.vars, ORDER_IMPORTS: imports as unknown as Env["ORDER_IMPORTS"], EVENTS: events as unknown as Env["EVENTS"] },
    ctx,
    () => fakeDatabases,
    (overrides.reports ?? reports) as ReportRuns,
    overrides.send ?? fake.send,
    // Step 16: audit rows are recorded, so tests can read exactly what would be stored.
    async (entry) => void fake.audit.push(entry),
    // Step 20: the plan comes from fake.plan WITHOUT a database query, so tests
    // that count queries stay exact. billing tests pass their own.
    { plans: overrides.plans ?? testPlans, gateway: overrides.gateway },
  );
  await waitOnExecutionContext(ctx);
  return res;
}
