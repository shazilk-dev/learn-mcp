// THE ROLE CHECK (book lesson 19.10), read from Postgres's own catalog, so it
// covers tables that don't exist yet: a future migration that forgets row-level
// security, forgets FORCE, grants too much or adds a view that skips the
// policies fails here, before it ever reaches Neon.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { connect, requireMigrations } from "./db";
import { COMPANY_TABLES, COMPANY_VIEWS } from "./fixtures";

const db = connect();
beforeAll(async () => {
  await db.client.connect();
  await requireMigrations(db.sql, "0006_audit_log.sql");
});
afterAll(() => db.client.end());

// Exactly what the Worker's role may do on each table (PLAN.md 2.3). History
// tables are insert-only; nothing is deletable except a draft order's line.
const PRIVILEGES: Record<string, string[]> = {
  company_settings: ["SELECT", "INSERT", "UPDATE"],
  products: ["SELECT", "INSERT", "UPDATE"],
  suppliers: ["SELECT", "INSERT", "UPDATE"],
  supplier_products: ["SELECT", "INSERT", "UPDATE"],
  stock_movements: ["SELECT", "INSERT"],
  stock_counts: ["SELECT", "INSERT"],
  stock_count_lines: ["SELECT", "INSERT"],
  order_counters: ["SELECT", "INSERT", "UPDATE"],
  purchase_orders: ["SELECT", "INSERT", "UPDATE"],
  purchase_order_lines: ["SELECT", "INSERT", "UPDATE", "DELETE"],
  deliveries: ["SELECT", "INSERT"],
  delivery_lines: ["SELECT", "INSERT"],
  reminders: ["SELECT", "INSERT", "UPDATE"],
  price_list_imports: ["SELECT", "INSERT"],
  audit_log: ["SELECT", "INSERT"],
  stock_on_hand: ["SELECT"],
};
const ALL = ["SELECT", "INSERT", "UPDATE", "DELETE", "TRUNCATE", "REFERENCES", "TRIGGER"];

describe("the Worker's role", () => {
  it("can't skip row-level security, isn't a superuser and can't make roles or databases", async () => {
    const role = await db.one("SELECT rolsuper, rolbypassrls, rolcreaterole, rolcreatedb, rolinherit FROM pg_roles WHERE rolname = 'app_connector'");
    expect(role).toEqual({ rolsuper: false, rolbypassrls: false, rolcreaterole: false, rolcreatedb: false, rolinherit: true });
  });

  it("is a member of no other role (so it inherits nothing)", async () => {
    const rows = await db.sql("SELECT r.rolname FROM pg_auth_members m JOIN pg_roles r ON r.oid = m.roleid JOIN pg_roles u ON u.oid = m.member WHERE u.rolname = 'app_connector'");
    expect(rows).toEqual([]);
  });

  it("can't create anything in the schema, and can't read the migration log", async () => {
    expect((await db.one("SELECT has_schema_privilege('app_connector', 'public', 'CREATE') AS c")).c).toBe(false);
    expect((await db.one("SELECT has_table_privilege('app_connector', 'schema_migrations', 'SELECT') AS c")).c).toBe(false);
  });

  it("has exactly the verbs each table needs, and no more", async () => {
    const found: Record<string, string[]> = {};
    for (const table of Object.keys(PRIVILEGES)) {
      found[table] = [];
      for (const verb of ALL) {
        if ((await db.one("SELECT has_table_privilege('app_connector', $1, $2) AS ok", [table, verb])).ok) found[table].push(verb);
      }
    }
    expect(found).toEqual(PRIVILEGES);
  });

  it("nobody has TRUNCATE on a company table (row-level security doesn't apply to it)", async () => {
    const rows = await db.sql(
      `SELECT c.relname, a.grantee::regrole::text AS grantee
       FROM pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) a
       WHERE c.relnamespace = 'public'::regnamespace AND c.relname = ANY($1) AND a.privilege_type = 'TRUNCATE'`,
      [[...COMPANY_TABLES]],
    );
    expect(rows).toEqual([]);
  });
});

describe("every table and view", () => {
  it("the list of company tables matches the database (a new table must join the isolation tests)", async () => {
    const rows = await db.sql("SELECT relname FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind = 'r' AND relname <> 'schema_migrations' ORDER BY relname");
    expect(rows.map((r) => r.relname)).toEqual([...COMPANY_TABLES].sort());
  });

  it("has row-level security ENABLED and FORCED", async () => {
    const rows = await db.sql("SELECT relname, relrowsecurity, relforcerowsecurity FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind = 'r' AND relname <> 'schema_migrations'");
    for (const r of rows) expect(r, String(r.relname)).toMatchObject({ relrowsecurity: true, relforcerowsecurity: true });
  });

  it("has ONE policy, for app_connector only, with the same company rule in USING and WITH CHECK", async () => {
    const rule = "(org_id = current_setting('app.tenant_id'::text, true))";
    for (const table of COMPANY_TABLES) {
      const policies = await db.sql("SELECT cmd, permissive, roles::text[] AS roles, qual, with_check FROM pg_policies WHERE schemaname = 'public' AND tablename = $1", [table]);
      expect(policies, table).toEqual([{ cmd: "ALL", permissive: "PERMISSIVE", roles: ["app_connector"], qual: rule, with_check: rule }]);
    }
  });

  it("has the company as the first column of its primary key", async () => {
    for (const table of COMPANY_TABLES) {
      const row = await db.one(
        `SELECT a.attname FROM pg_index i JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = i.indkey[0]
         WHERE i.indrelid = $1::regclass AND i.indisprimary`,
        [table],
      );
      expect(row.attname, table).toBe("org_id");
    }
  });

  it("every foreign key includes the company, so no row can point into another company", async () => {
    const rows = await db.sql(
      `SELECT conrelid::regclass::text AS tbl, conname, (SELECT array_agg(attname::text) FROM pg_attribute WHERE attrelid = conrelid AND attnum = ANY(conkey)) AS cols
       FROM pg_constraint WHERE contype = 'f' AND connamespace = 'public'::regnamespace`,
    );
    expect(rows.length).toBeGreaterThan(10);
    for (const r of rows) expect(r.cols as string[], `${r.tbl}.${r.conname}`).toContain("org_id");
  });

  it("views run as the CALLER (security_invoker), so the policies apply through them", async () => {
    const rows = await db.sql("SELECT relname, reloptions FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind IN ('v', 'm') ORDER BY relname");
    expect(rows.map((r) => r.relname)).toEqual([...COMPANY_VIEWS]);
    for (const r of rows) expect(r.reloptions as string[], String(r.relname)).toContain("security_invoker=true");
  });

  it("the app can call no function here directly (the triggers still run for it)", async () => {
    const rows = await db.sql("SELECT proname FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND has_function_privilege('app_connector', oid, 'EXECUTE')");
    expect(rows).toEqual([]);
  });

  it("no function runs with its owner's rights (SECURITY DEFINER would skip row-level security)", async () => {
    const rows = await db.sql("SELECT proname FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND prosecdef");
    expect(rows).toEqual([]);
  });
});
