import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { handle } from "../src/index";
import { fakeDatabases } from "./fake-db";

// Sends a request to the Worker with the recording fake database plugged in
// (see fake-db.ts). Sign-in and tokens still use the real local D1.
export async function fetchWorker(url: string, init: RequestInit): Promise<Response> {
  const ctx = createExecutionContext();
  const res = await handle(new Request(url, init), env, ctx, () => fakeDatabases);
  await waitOnExecutionContext(ctx);
  return res;
}
