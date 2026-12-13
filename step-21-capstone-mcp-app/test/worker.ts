import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { handle } from "../src/index";
import { fake, fakeDatabases, fakeRuns } from "./fake-db";
import type { OrderRuns } from "../src/order-runs";

// Sends a request to the Worker with the recording fake database plugged in
// (see fake-db.ts). Sign-in and tokens still use the real local D1.
// Phase 5: the order clocks are recorded (fake.runs) unless a test passes the real Workflow.
export async function fetchWorker(url: string, init: RequestInit, runs: OrderRuns = fakeRuns): Promise<Response> {
  const ctx = createExecutionContext();
  const res = await handle(
    new Request(url, init),
    env,
    ctx,
    () => fakeDatabases,
    // Step 16: audit rows are recorded, so tests can read exactly what would be stored.
    async (entry) => void fake.audit.push(entry),
    runs,
  );
  await waitOnExecutionContext(ctx);
  return res;
}
