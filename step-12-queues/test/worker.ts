import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { handle } from "../src/index";
import { fake, fakeDatabases } from "./fake-db";

// Sends a request to the Worker with the recording fake database plugged in
// (see fake-db.ts). Sign-in and tokens still use the real local D1.
export async function fetchWorker(url: string, init: RequestInit): Promise<Response> {
  const ctx = createExecutionContext();
  // Messages are recorded, not delivered: the consumer is tested on its own
  // (test/imports.test.ts), where the test decides when a batch arrives.
  const imports = { sendBatch: async (messages: { body: unknown }[]) => {
    if (fake.sendFails) throw new Error("queue unavailable");
    fake.sent.push(...messages.map((m) => m.body));
  } };
  const res = await handle(new Request(url, init), { ...env, ORDER_IMPORTS: imports as unknown as Env["ORDER_IMPORTS"] }, ctx, () => fakeDatabases);
  await waitOnExecutionContext(ctx);
  return res;
}
