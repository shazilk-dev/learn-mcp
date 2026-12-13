// Step 20 against a REAL Postgres: the billing SQL, the webhook's narrow lookup
// and row-level security, all as the Worker's own role. Needs DATABASE_URL (the
// OWNER string of your test database, migrated). Run: npm run test:sql
//
// Billing commits are real here (the webhook uses its own transactions), so the
// two test companies are removed before and after.
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { applySubscription, neonPlans, recordCheckout, type Subscription } from "../../src/billing-store";
import { tenantDb, type Row, type SharedDb } from "../../src/db";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("Set DATABASE_URL (the OWNER string of your test database) and run npm run db:migrate first.");

const A = "billing-a";
const B = "billing-b";
const owner = new pg.Client({ connectionString: url });

const db: SharedDb = tenantDb(async () => {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  await client.query("SET ROLE app_connector");
  return {
    conn: { query: async (text: string, params?: unknown[]) => ({ rows: (await client.query(text, params)).rows as Row[] }) },
    release: () => client.end(),
  };
}, 30_000);

// The owner is under FORCE row-level security too, so it cleans as a company.
async function clean() {
  for (const org of [A, B]) {
    await owner.query("BEGIN");
    await owner.query("SELECT set_config('app.tenant_id', $1, true)", [org]);
    for (const table of ["stripe_events", "checkout_sessions", "company_billing", "audit_log"]) {
      await owner.query(`DELETE FROM ${table} WHERE org_id = $1`, [org]);
    }
    await owner.query("COMMIT");
  }
}

beforeAll(async () => {
  await owner.connect();
});
beforeEach(clean);
afterAll(async () => {
  await clean();
  await owner.end();
});

const sub = (plan: "pro" | "team", extra: Partial<Subscription> = {}): Subscription => ({
  id: "sub_test_companyA1",
  customerId: "cus_test_companyA1",
  status: "active",
  lookupKey: `stockroom_${plan}_monthly`,
  ...extra,
});
const apply = (orgId: string, id: string, created: number, s: Subscription, startsSubscription = true) =>
  db.forTenant(orgId, (query) => applySubscription(query, orgId, { id, type: "checkout.session.completed", created, startsSubscription }, s));
const planOf = async (orgId: string) => (await neonPlans(db).state(orgId)).plan;

describe("plans in Postgres", () => {
  it("a company with no billing row is on the free plan, with its limits", async () => {
    await expect(neonPlans(db).state(A)).resolves.toMatchObject({ plan: "free", status: "none", limits: { calls: 30, reports: 0, import_rows: 0 } });
    expect((await neonPlans(db).list(A)).map((o) => o.plan)).toEqual(["free", "pro", "team"]);
  });

  it("applying a subscription changes that company's plan only", async () => {
    await expect(apply(A, "evt_test_00001", 100, sub("pro"))).resolves.toMatchObject({ result: "changed", from: "free", to: "pro" });
    await expect(planOf(A)).resolves.toBe("pro");
    await expect(planOf(B)).resolves.toBe("free");
  });

  it("the same event twice counts once, and an older event never undoes a newer one", async () => {
    await apply(A, "evt_test_00002", 200, sub("team"));
    await expect(apply(A, "evt_test_00002", 200, sub("pro"))).resolves.toEqual({ result: "duplicate" });
    await expect(apply(A, "evt_test_00003", 150, sub("pro"))).resolves.toEqual({ result: "stale" });
    await expect(planOf(A)).resolves.toBe("team");
  });

  it("a cancelled subscription is the free plan again, and a late event about another subscription is ignored", async () => {
    await apply(A, "evt_test_00004", 100, sub("pro"));
    await expect(apply(A, "evt_test_00005", 200, sub("pro", { status: "canceled" }), false)).resolves.toMatchObject({ result: "changed", to: "free" });
    await apply(A, "evt_test_00006", 300, sub("team", { id: "sub_test_companyA2" }));
    await expect(apply(A, "evt_test_00007", 400, sub("pro", { status: "canceled" }), false)).resolves.toEqual({ result: "other_subscription" });
    await expect(planOf(A)).resolves.toBe("team");
  });

  it("one Stripe subscription can never belong to two companies", async () => {
    await apply(A, "evt_test_00008", 100, sub("pro"));
    await expect(apply(B, "evt_test_00009", 100, sub("pro"))).rejects.toThrow();
    await expect(planOf(B)).resolves.toBe("free");
  });
});

describe("the webhook's lookup: an id gives back a company, and nothing else", () => {
  it("finds the company by the recorded Checkout session and by its subscription", async () => {
    await db.forTenant(A, (query) => recordCheckout(query, A, "cs_test_companyA1", "pro", "user-a"));
    await expect(db.companyForStripeRef("cs_test_companyA1")).resolves.toBe(A);
    await apply(A, "evt_test_00010", 100, sub("pro"));
    await expect(db.companyForStripeRef("sub_test_companyA1")).resolves.toBe(A);
  });

  it("an id nobody recorded, or one that is not a Stripe id, finds no company", async () => {
    await expect(db.companyForStripeRef("cs_test_neverRecorded")).resolves.toBeNull();
    await expect(db.companyForStripeRef(B)).resolves.toBeNull();
    await expect(db.companyForStripeRef("cs_test_x' OR '1'='1")).resolves.toBeNull();
  });
});

describe("row-level security on the billing tables", () => {
  const as = async <T>(settings: Record<string, string>, work: () => Promise<T>) => {
    await owner.query("BEGIN");
    try {
      await owner.query("SET LOCAL ROLE app_connector");
      for (const [name, value] of Object.entries(settings)) await owner.query("SELECT set_config($1, $2, true)", [name, value]);
      return await work();
    } finally {
      await owner.query("ROLLBACK");
    }
  };

  beforeEach(async () => {
    await db.forTenant(A, (query) => recordCheckout(query, A, "cs_test_companyA2", "pro", "user-a"));
    await apply(A, "evt_test_00011", 100, sub("pro"));
  });

  it("company B sees none of A's rows, even without a WHERE", async () => {
    await as({ "app.tenant_id": B }, async () => {
      for (const table of ["company_billing", "checkout_sessions", "stripe_events"]) {
        expect((await owner.query(`SELECT * FROM ${table}`)).rows, table).toEqual([]);
      }
    });
  });

  it("company B cannot change A's plan, or write a row in A's name", async () => {
    await as({ "app.tenant_id": B }, async () => {
      expect((await owner.query("UPDATE company_billing SET plan = 'free' WHERE org_id = $1", [A])).rowCount).toBe(0);
      await expect(owner.query("INSERT INTO checkout_sessions (org_id, session_id, plan, created_by) VALUES ($1, 'cs_test_forged01', 'team', 'x')", [A])).rejects.toThrow(/row-level security/);
    });
    await expect(planOf(A)).resolves.toBe("pro");
  });

  it("holding a Stripe id lets you read that one row and never write it", async () => {
    await as({ "app.stripe_ref": "sub_test_companyA1" }, async () => {
      expect((await owner.query("SELECT org_id FROM company_billing")).rows).toEqual([{ org_id: A }]);
      expect((await owner.query("UPDATE company_billing SET plan = 'team'")).rowCount).toBe(0);
    });
  });

  it("the Worker's role cannot change the price list or delete billing history", async () => {
    await as({ "app.tenant_id": A }, async () => {
      await expect(owner.query("UPDATE plans SET monthly_calls = 999999")).rejects.toThrow(/permission denied/);
    });
    await as({ "app.tenant_id": A }, async () => {
      await expect(owner.query("DELETE FROM stripe_events")).rejects.toThrow(/permission denied/);
    });
  });
});
