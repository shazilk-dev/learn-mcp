import { z } from "zod";

// ---------------------------------------------------------------------------
// Step 17: the ONE place that writes logs and starts spans.
//
// One door matters for two reasons: every line has the same shape, so Workers
// Logs can search and count it, and "no secrets or personal data in logs" is a
// rule that can be checked (scripts/check-architecture.sh lets no other file in
// src/ write to the console).
//
// This file has no Cloudflare imports on purpose: the server code is also run
// by the SQL tests in plain Node. The real tracer is plugged in by trace.ts.
// ---------------------------------------------------------------------------

// Only simple values: an object or a row can't be logged by accident.
export type LogFields = Record<string, string | number | boolean | undefined>;

// One JSON line. `event` says what kind of line it is:
//   mcp_request, tool_call, operation, queue_message, workflow_stage, problem
export function logLine(event: string, fields: LogFields): void {
  console.log(JSON.stringify({ event, ...fields }));
}

export const tenantLabel = (orgId: string) => `org:${orgId}`;

// WHAT KIND of error, never its message: a database or network message can
// quote the values that caused it (an email, a customer name).
export function errorType(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === "string" && /^[A-Z0-9_]{2,40}$/.test(code)) return code; // e.g. Postgres 57014
  const name = (error as { name?: unknown } | null)?.name;
  return typeof name === "string" && /^[A-Za-z0-9_]{1,60}$/.test(name) ? name : "unknown";
}

// A tool that turns an error into a friendly answer still says here what really
// went wrong, so the tool_call line (guard.ts) can record it. A WeakMap, so
// nothing is added to the answer the client sees and nothing stays in memory.
const errorTypes = new WeakMap<object, string>();
export function tagErrorType<T extends object>(result: T, type: string): T {
  errorTypes.set(result, type);
  return result;
}
export const errorTypeOf = (result: unknown): string | undefined =>
  result && typeof result === "object" ? errorTypes.get(result) : undefined;

// One line per request: a request whose tool ran has its tool_call line
// (guard.ts), so index.ts adds an mcp_request line only for the others. Keyed
// by the request's own context object, so nothing outlives the request.
const loggedTools = new WeakSet<object>();
export const markToolLogged = (request: object) => void loggedTools.add(request);
export const wasToolLogged = (request: object) => loggedTools.has(request);

// ---- Traces -----------------------------------------------------------------

// Where a piece of work was started, so work done later (a queue consumer, a
// Workflow) can be connected to the request that asked for it. Cloudflare does
// not pass this across a queue by itself.
export const traceCarrier = z.object({ traceId: z.string().regex(/^[0-9a-f]{32}$/), spanId: z.string().regex(/^[0-9a-f]{16}$/) });
export type TraceCarrier = z.infer<typeof traceCarrier>;

export type SpanAttributes = Record<string, string | number | boolean | undefined>;

export interface Tracer {
  // `link` is the trace that asked for this work, if there was one.
  span<T>(name: string, attributes: SpanAttributes, link: TraceCarrier | undefined, work: () => Promise<T>): Promise<T>;
  // The current span's ids, or undefined when this request is not being traced.
  carrier(): TraceCarrier | undefined;
}

// Without a real tracer (plain Node), the work simply runs.
let tracer: Tracer = { span: (_name, _attributes, _link, work) => work(), carrier: () => undefined };

// Called once when the Worker loads (trace.ts). It swaps the implementation
// only: no request data is ever kept here.
export function useTracer(real: Tracer): void {
  tracer = real;
}

export const withSpan = <T>(name: string, attributes: SpanAttributes, work: () => Promise<T>, link?: TraceCarrier): Promise<T> =>
  tracer.span(name, attributes, link, work);

export const currentTrace = (): TraceCarrier | undefined => tracer.carrier();
