import { DurableObject } from "cloudflare:workers";
import { METERS, type Meter } from "./plans";
import { tenantCompanyObjectName, type TenantContext } from "./tenant";

// ---------------------------------------------------------------------------
// Step 20: one usage counter per COMPANY, named org:<orgId>:usage.
//
// Why a Durable Object: the limit must hold when twenty calls arrive at once.
// Every call for one name reaches the SAME object, which runs on one thread,
// and each method below reads and writes with the SYNCHRONOUS storage API and
// no `await` in between, so no other call can slip into the middle.
//   * Workers KV can be up to a minute stale: two calls would both read "1 left".
//   * Worker memory is lost and is not shared between copies of the Worker.
// Because each company has its own object, one company's calls can never count
// against another's.
//
// The LIMIT is passed in on every call (it comes from the company's plan in
// Neon), so an upgrade takes effect on the very next call.
// ---------------------------------------------------------------------------

export interface Taken {
  allowed: boolean;
  used: number;
  limit: number;
}

export class UsageMeter extends DurableObject<Env> {
  // Uses `amount` of this month's `meter`, or refuses and counts nothing.
  // `key` names one piece of work (a report id, a file's hash): taking the same
  // key again is free, so a retry is never billed twice.
  take(period: string, meter: Meter, amount: number, limit: number, key?: string): Taken {
    const used = this.used(period, meter);
    const keyName = key === undefined ? undefined : `key:${period}:${meter}:${key}`;
    if (keyName && this.ctx.storage.kv.get(keyName) !== undefined) return { allowed: true, used, limit };
    if (amount <= 0 || used + amount > limit) return { allowed: false, used, limit };
    this.ctx.storage.kv.put(`used:${period}:${meter}`, used + amount);
    if (keyName) this.ctx.storage.kv.put(keyName, amount);
    return { allowed: true, used: used + amount, limit };
  }

  // Gives back what a keyed piece of work took, when it never started.
  release(period: string, meter: Meter, key: string): void {
    const keyName = `key:${period}:${meter}:${key}`;
    const amount = this.ctx.storage.kv.get<number>(keyName);
    if (amount === undefined) return;
    this.ctx.storage.kv.delete(keyName);
    this.ctx.storage.kv.put(`used:${period}:${meter}`, Math.max(0, this.used(period, meter) - amount));
  }

  usage(period: string): Record<Meter, number> {
    return Object.fromEntries(METERS.map((m) => [m, this.used(period, m)])) as Record<Meter, number>;
  }

  private used(period: string, meter: Meter): number {
    return this.ctx.storage.kv.get<number>(`used:${period}:${meter}`) ?? 0;
  }
}

// What the server needs from the object; tests may pass their own.
export interface UsageStore {
  take(period: string, meter: Meter, amount: number, limit: number, key?: string): Promise<Taken> | Taken;
  release(period: string, meter: Meter, key: string): Promise<void> | void;
  usage(period: string): Promise<Record<Meter, number>> | Record<Meter, number>;
}

// The one object of this company, named from the verified token's company.
export const usageFor = (namespace: DurableObjectNamespace<UsageMeter>, who: Pick<TenantContext, "orgId">) =>
  namespace.getByName(tenantCompanyObjectName(who, "usage"));
