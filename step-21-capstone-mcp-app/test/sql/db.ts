// Shared by the SQL tests: a connection to the REAL test Postgres (the OWNER
// string in DATABASE_URL, from .dev.vars or CI), and small helpers.
//
// How the tests work: each test opens a transaction as the owner, builds what
// it needs, then switches to the Worker's role with SET LOCAL ROLE
// app_connector, so everything after that runs with exactly the rights and the
// row-level security the deployed Worker has. ROLLBACK at the end removes it
// all. (The concurrency tests need real COMMITs on separate connections; they
// use their own company ids and clean up after themselves.)
import pg from "pg";

export type Row = Record<string, unknown>;

export function databaseUrl(): string {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("Set DATABASE_URL (the OWNER string of your TEST database; see .dev.vars.example), then run npm run db:migrate and npm run test:sql.");
  return url;
}

export function connect() {
  const client = new pg.Client({ connectionString: databaseUrl() });
  const sql = async (text: string, params: unknown[] = []) => (await client.query(text, params)).rows as Row[];
  const one = async (text: string, params: unknown[] = []) => (await sql(text, params))[0] ?? {};
  return {
    client,
    sql,
    one,
    asConnector: () => sql("SET LOCAL ROLE app_connector"),
    asOwner: () => sql("RESET ROLE"),
    // '' is what a transaction-local setting reads as once it has ended; it
    // matches no company, exactly like a setting that was never made.
    setCompany: (org: string | null) => sql("SELECT set_config('app.tenant_id', $1, true)", [org ?? ""]),
    // Runs SQL that MUST fail, without breaking the surrounding transaction,
    // and returns the error so a test can check it was refused for the right reason.
    async refused(text: string, params: unknown[] = []): Promise<{ message: string; code?: string; constraint?: string }> {
      await client.query("SAVEPOINT attempt");
      try {
        await client.query(text, params);
      } catch (error) {
        await client.query("ROLLBACK TO SAVEPOINT attempt");
        const e = error as { message: string; code?: string; constraint?: string };
        return { message: e.message, code: e.code, constraint: e.constraint };
      }
      await client.query("ROLLBACK TO SAVEPOINT attempt");
      throw new Error(`expected this to be refused, but it ran: ${text}`);
    },
    // How many rows a statement changed (for "0 rows" checks).
    async changed(text: string, params: unknown[] = []): Promise<number> {
      return (await client.query(text, params)).rowCount ?? 0;
    },
  };
}

export async function requireMigrations(sql: (text: string) => Promise<Row[]>, last: string) {
  const [row] = await sql(`SELECT count(*)::int AS n FROM schema_migrations WHERE name = '${last}'`).catch(() => [{ n: 0 }]);
  if (row?.n !== 1) throw new Error(`Migration ${last} has not run on the test database. Run npm run db:migrate first.`);
}

// A company id no other test (or an earlier run) uses, for tests that COMMIT.
export const uniqueCompany = (label: string) => `test-${label}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

// Removes everything a committed test wrote for these companies, children
// before parents. Runs as the owner (the app's role may not delete history).
export async function removeCompanies(sql: (text: string, params?: unknown[]) => Promise<Row[]>, orgs: string[]) {
  for (const table of [
    "audit_log", "reminders", "delivery_lines", "deliveries", "purchase_order_lines", "purchase_orders", "order_counters",
    "price_list_imports", "stock_count_lines", "stock_counts", "stock_movements", "supplier_products", "suppliers", "products", "company_settings",
  ]) {
    await sql(`DELETE FROM ${table} WHERE org_id = ANY($1)`, [orgs]);
  }
}
