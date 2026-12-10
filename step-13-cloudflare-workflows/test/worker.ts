import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { handle } from "../src/index";
import { fake, fakeDatabases } from "./fake-db";

// Sends a request to the Worker with the recording fake database plugged in
// (see fake-db.ts). Sign-in and tokens still use the real local D1.
export async function fetchWorker(url: string, init: RequestInit, overrides: { reports?: unknown } = {}): Promise<Response> {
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
    }),
  };
  const res = await handle(
    new Request(url, init),
    { ...env, ORDER_IMPORTS: imports as unknown as Env["ORDER_IMPORTS"], SALES_REPORTS: (overrides.reports ?? reports) as unknown as Env["SALES_REPORTS"] },
    ctx,
    () => fakeDatabases,
  );
  await waitOnExecutionContext(ctx);
  return res;
}
