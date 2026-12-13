// Step 16: the audit log (migration 0019) on REAL Postgres, as app_connector,
// the Worker's role. Every test runs inside BEGIN ... ROLLBACK.
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { INSERT_AUDIT_SQL, OUTCOMES, writeAudit, type AuditEntry } from "../../src/audit";
import type { Query } from "../../src/db";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("Set DATABASE_URL (the OWNER string of your test database; see .dev.vars.example), run npm run db:migrate, then npm run test:sql.");

const client = new pg.Client({ connectionString: url });
const query: Query = async (text, params) => (await client.query(text, params)).rows;

const A = "it-audit-a";
const B = "it-audit-b";
const asCompany = async (org: string) => {
  await client.query("SET LOCAL ROLE app_connector");
  await client.query("SELECT set_config('app.tenant_id', $1, true)", [org]);
};

const entry = (orgId: string, over: Partial<AuditEntry> = {}): AuditEntry => ({
  orgId,
  actorKind: "user",
  actor: "user-1",
  action: "update_company_settings",
  outcome: "ok",
  requestId: "req-1",
  ms: 12,
  ...over,
});

beforeAll(() => client.connect());
afterAll(() => client.end());
beforeEach(() => client.query("BEGIN"));
afterEach(() => client.query("ROLLBACK"));

describe("audit_log on real Postgres", () => {
  it("a company reads only its own rows (row-level security, forced)", async () => {
    await asCompany(A);
    await writeAudit(query, entry(A));
    await client.query("RESET ROLE");
    await asCompany(B);
    await writeAudit(query, entry(B, { actor: "user-b" }));
    expect((await query("SELECT actor FROM audit_log", [])).map((r) => r.actor)).toEqual(["user-b"]);
    await client.query("RESET ROLE");
    await asCompany(A);
    expect((await query("SELECT actor FROM audit_log", [])).map((r) => r.actor)).toEqual(["user-1"]);
  });

  it("a company cannot write a row for another company", async () => {
    await asCompany(A);
    await client.query("SAVEPOINT s");
    await expect(writeAudit(query, entry(B))).rejects.toThrow(/row-level security/);
    await client.query("ROLLBACK TO SAVEPOINT s");
  });

  it("with no company set, nothing is visible and nothing can be written", async () => {
    await client.query("SET LOCAL ROLE app_connector");
    expect(await query("SELECT * FROM audit_log", [])).toEqual([]);
    await client.query("SAVEPOINT s");
    await expect(writeAudit(query, entry(A))).rejects.toThrow(/row-level security/);
    await client.query("ROLLBACK TO SAVEPOINT s");
  });

  it("the app can add and read rows, but never change or delete them", async () => {
    await asCompany(A);
    await writeAudit(query, entry(A));
    await client.query("SAVEPOINT s");
    await expect(client.query("UPDATE audit_log SET outcome = 'ok'")).rejects.toThrow(/permission denied/);
    await client.query("ROLLBACK TO SAVEPOINT s");
    await expect(client.query("DELETE FROM audit_log")).rejects.toThrow(/permission denied/);
    await client.query("ROLLBACK TO SAVEPOINT s").catch(() => undefined);
  });

  it("every outcome the code can write is accepted, and free text is refused", async () => {
    await asCompany(A);
    for (const outcome of OUTCOMES) await writeAudit(query, entry(A, { outcome }));
    await client.query("SAVEPOINT s");
    // A sentence with spaces, an email or a name can never be stored as an outcome.
    await expect(client.query(INSERT_AUDIT_SQL, [A, "user", "u", "tool", "failed for Ayesha <a@example.com>", "r", 1])).rejects.toThrow(/check constraint/);
    await client.query("ROLLBACK TO SAVEPOINT s");
    // ...nor as an action, an actor or a request id that is too long.
    await expect(client.query(INSERT_AUDIT_SQL, [A, "user", "u", "Some Tool With Spaces", "ok", "r", 1])).rejects.toThrow(/check constraint/);
    await client.query("ROLLBACK TO SAVEPOINT s");
    await expect(client.query(INSERT_AUDIT_SQL, [A, "robot", "u", "tool", "ok", "r", 1])).rejects.toThrow(/check constraint/);
    await client.query("ROLLBACK TO SAVEPOINT s");
    await expect(client.query(INSERT_AUDIT_SQL, [A, "user", "u".repeat(65), "tool", "ok", "r", 1])).rejects.toThrow(/check constraint/);
    await client.query("ROLLBACK TO SAVEPOINT s");
  });

  it("work with no person behind it is recorded as a service identity", async () => {
    await asCompany(A);
    await writeAudit(query, entry(A, { actorKind: "service", actor: "service:import-dlq", action: "import.give_up", outcome: "refused" }));
    expect(await query("SELECT actor_kind, actor, action FROM audit_log", [])).toEqual([{ actor_kind: "service", actor: "service:import-dlq", action: "import.give_up" }]);
  });

  it("has no column that could hold arguments, results or personal data", async () => {
    const cols = await query("SELECT column_name FROM information_schema.columns WHERE table_name = 'audit_log' ORDER BY ordinal_position", []);
    expect(cols.map((c) => c.column_name)).toEqual(["org_id", "id", "at", "actor_kind", "actor", "action", "outcome", "request_id", "ms"]);
  });
});
