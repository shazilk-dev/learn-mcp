import { describeDbError, type Query } from "./db";
import { wakeFor } from "./event-delivery";
import { importMessage } from "./import-rules";
import { giveUpBatch, importBatch, refuseForPlan, type BatchResult } from "./imports";
import { resolveRoute, type Databases } from "./router";
import { currentRole } from "./tenant";
import { neonPlans } from "./billing-store";
import type { PlanSource } from "./plans";
import { SERVICE, auditJob, type Outcome } from "./audit";
import { errorType, logLine, tenantLabel, withSpan } from "./observe";

// The Worker's queue() handler. A message arrives with no signed-in request
// behind it, so everything is checked again here: its shape, which database the
// company uses, that the import belongs to that company, and that the person
// still has the right to import.
//
// What is retried and what is not:
//   * a bad ROW (unknown name, bad date): recorded as failed, never retried,
//     because the same text would fail the same way every time;
//   * a database or network problem: the whole transaction rolled back, so the
//     message is retried; after max_retries it goes to the dead-letter queue;
//   * a message that is not ours at all: logged and dropped.

export const DLQ_SUFFIX = "-dlq";
// Wait a little longer on each try: a sleeping or busy database needs time.
const delaySeconds = (attempts: number) => Math.min(30 * 2 ** (attempts - 1), 600);

export async function consumeImports(
  batch: MessageBatch,
  env: Env,
  databases: Databases,
  today: () => Date = () => new Date(),
  // Step 20: the company\'s plan as it is when the batch is processed.
  plans: PlanSource = neonPlans(databases.shared),
): Promise<void> {
  const deadLetter = batch.queue.endsWith(DLQ_SUFFIX);
  // One message at a time: each is one transaction, and they share the
  // company's order-number counter anyway.
  for (const message of batch.messages) {
    const parsed = importMessage.safeParse(message.body);
    if (!parsed.success) {
      logLine("queue_message", { queue: batch.queue, outcome: "bad_message", messageId: message.id });
      message.ack();
      continue;
    }
    const { envelope, importId, rows } = parsed.data;
    const { orgId, userId, requestId } = envelope;
    const started = Date.now();
    const log = (outcome: string, extra: Record<string, number | string> = {}) =>
      logLine("queue_message", { tenant: tenantLabel(orgId), requestId, queue: batch.queue, importId, outcome, attempts: message.attempts, ms: Date.now() - started, ...extra });

    // Step 17: a span per message, linked to the tool call that queued it.
    await withSpan("queue.consume order-imports", { queue: batch.queue, importId, requestId, tenant: tenantLabel(orgId) }, async () => {
    try {
      const { db } = await resolveRoute(orgId, databases, env.SETTINGS_KV);
      // Step 20: the plan may have been cancelled while this waited in the queue.
      const planCovers = deadLetter || (await plans.state(orgId)).limits.import_rows > 0;
      const result: BatchResult = await db.forTenant(orgId, (query: Query) =>
        deadLetter
          ? giveUpBatch(query, orgId, userId, importId, rows)
          : !planCovers
            ? refuseForPlan(query, orgId, userId, importId, rows)
            : importBatch(
              query,
              orgId,
              userId,
              importId,
              rows,
              async () => (await currentRole(env.AUTH_DB, userId, orgId)) === "admin",
              today().toISOString().slice(0, 10),
            ),
      );
      if (!planCovers) log("stopped_plan");
      log(deadLetter ? `gave_up_${result.outcome}` : result.outcome, result.outcome === "written" ? { imported: result.imported, failed: result.failed } : {});
      message.ack();
      // Step 16: who did this. A normal batch acts FOR the person who started the
      // import; the dead-letter step has no person behind it, so it runs under
      // its own service identity. A "refused" batch means that person lost their
      // admin rights since they started: it wrote nothing.
      const outcome: Outcome = !planCovers ? "over_limit" : result.outcome === "refused" ? "stopped_no_authority" : result.outcome === "written" ? "ok" : "refused";
      await auditJob(db, {
        orgId,
        actorKind: deadLetter ? "service" : "user",
        actor: deadLetter ? SERVICE.importDeadLetter : userId,
        action: deadLetter ? "import.give_up" : "import.batch",
        outcome,
        requestId,
        ms: 0,
      });
      // Step 15: after the COMMIT. If this send fails, the event is still in the
      // outbox and goes out with the next wake-up, so the import is not redone.
      if (result.outcome === "written" && result.wake) {
        await env.EVENTS.send(wakeFor(envelope)).catch(() => log("events_queue_failed"));
      }
    } catch (error) {
      log(`retry_${describeDbError(error)}`, { errorType: errorType(error) });
      message.retry({ delaySeconds: delaySeconds(message.attempts) });
    }
    }, parsed.data.trace);
  }
}
