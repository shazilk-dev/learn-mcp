import { tracing } from "cloudflare:workers";
import { errorType, traceCarrier, useTracer } from "./observe";

// Step 17: plugs Cloudflare's tracer into observe.ts. Workers trace KV, D1,
// Durable Objects and queue sends by themselves, but not our Postgres queries
// over Hyperdrive, so the code adds its own spans with withSpan().
// With tracing off (local dev, tests) enterSpan still runs the work.
useTracer({
  span: (name, attributes, link, work) =>
    tracing.enterSpan(name, async (span) => {
      for (const [key, value] of Object.entries(attributes)) if (value !== undefined) span.setAttribute(key, value);
      if (link) {
        // Written as attributes too, so the two traces can be found by search
        // even where the dashboard does not draw links.
        span.setAttribute("link.trace_id", link.traceId);
        span.setAttribute("link.span_id", link.spanId);
        span.addLink?.({ context: { ...link, traceFlags: 1 } });
      }
      try {
        return await work();
      } catch (error) {
        span.setAttribute("error.type", errorType(error));
        span.setStatus?.({ code: "error" });
        throw error;
      }
    }),
  carrier: () => {
    const span = tracing.getActiveSpan?.();
    if (!span?.isTraced) return undefined;
    const context = span.spanContext();
    const parsed = traceCarrier.safeParse({ traceId: context.traceId, spanId: context.spanId });
    return parsed.success ? parsed.data : undefined;
  },
});
