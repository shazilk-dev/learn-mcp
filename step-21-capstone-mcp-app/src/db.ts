import pg from "pg";
import { withSpan, tenantLabel } from "./observe";

// ---------------------------------------------------------------------------
// The ONE door to the inventory database.
//
// Every tool reaches Postgres through forTenant(orgId, work). It:
//   1. borrows a connection,
//   2. opens a transaction (BEGIN),
//   3. sets the company FOR THIS TRANSACTION ONLY:
//        set_config('app.tenant_id', $1, true)   <- `true` = "local to this transaction"
//      plus a time limit for every query in it,
//   4. runs the tool's queries,
//   5. COMMITs (or ROLLBACKs if anything failed) and gives the connection back.
//
// Why "this transaction only" matters: Hyperdrive reuses the same database
// connection for the next request, which may be ANOTHER company. A setting
// made with `false` would survive on that connection and the next caller would
// read our company's rows. With `true` it ends at COMMIT, so the next caller
// starts with no company and the row-level security policies show nothing
// until their own company is set. (Book lesson 19.9.)
//
// The company always comes from the verified token (index.ts), never from a
// tool argument. This file is the ONLY place in src/ allowed to call
// set_config; test/query-check.test.ts fails the build if any other file does.
// ---------------------------------------------------------------------------

export type Row = Record<string, unknown>;
// "Run this SQL with these parameters, give me the rows." Parameters ($1, $2...)
// travel separately from the SQL text, so a value can never change what the
// query does (no SQL injection).
export type Query = (text: string, params: unknown[]) => Promise<Row[]>;

// What the tools get: a way to run work as ONE company, in one transaction.
export interface Db {
  forTenant<T>(orgId: string, work: (query: Query) => Promise<T>): Promise<T>;
}

// The smallest thing forTenant needs from a connection. pg.Client has it; the
// Worker tests pass a recording fake (test/fake-db.ts).
export interface Connection {
  query(text: string, params?: unknown[]): Promise<{ rows: Row[] }>;
}
export type Connect = () => Promise<{ conn: Connection; release: () => Promise<void> }>;

// Lesson 19.17: a time limit on every query, so a slow or sleeping database
// gives a clear error quickly instead of hanging the tool call.
export const QUERY_TIMEOUT_MS = 3_000;
export const CONNECT_TIMEOUT_MS = 5_000;

// `timeoutMs` is the per-query limit. Production uses the default; the SQL tests
// over a slow home internet link ask for more patience.
export function tenantDb(connect: Connect, timeoutMs: number = QUERY_TIMEOUT_MS): Db {
  return {
    async forTenant(orgId, work) {
      // Fail before touching the database: an empty company would match nothing
      // (failing closed), but it always means a bug upstream, so say so loudly.
      if (!orgId) throw new Error("forTenant called without a company");
      // Step 17: one span per transaction, connecting included, so a trace shows
      // whether a slow call was waiting for a connection or for a query.
      return withSpan("db.transaction", { tenant: tenantLabel(orgId), "db.system": "postgresql" }, async () => {
      const { conn, release } = await connect();
      try {
        await conn.query("BEGIN");
        await conn.query("SELECT set_config('app.tenant_id', $1, true), set_config('statement_timeout', $2, true)", [orgId, String(timeoutMs)]);
        const result = await work(async (text, params) => (await conn.query(text, params)).rows);
        await conn.query("COMMIT");
        return result;
      } catch (error) {
        // Undo everything this tool call wrote. If the connection itself is
        // broken, ROLLBACK fails too; we still report the ORIGINAL error.
        await conn.query("ROLLBACK").catch(() => undefined);
        throw error;
      } finally {
        await release();
      }
      });
    },
  };
}

// Production: node-postgres through Cloudflare Hyperdrive. Hyperdrive keeps a
// pool of warm connections next to Neon, so opening a Client here per tool call
// is cheap (Cloudflare's docs recommend exactly this). The connection string
// comes from the Hyperdrive binding and logs in as the app_connector role,
// which cannot change the schema and cannot skip row-level security.
export function hyperdriveDb(hyperdrive: Hyperdrive): Db {
  return tenantDb(async () => {
    const client = new pg.Client({
      connectionString: hyperdrive.connectionString,
      connectionTimeoutMillis: CONNECT_TIMEOUT_MS,
    });
    // Step 17 (found by the end-to-end tests): on Workers the socket reports its
    // own closing, after end(), as an "error" event. With no listener that is
    // thrown as an uncaught error on every connection. A query that really
    // fails still rejects its own promise, so nothing is hidden here.
    client.on("error", () => {});
    await client.connect();
    return {
      conn: { query: async (text, params) => ({ rows: (await client.query(text, params)).rows as Row[] }) },
      release: () => client.end(),
    };
  });
}

// ---- Errors a tool may show to the model ------------------------------------

// A problem the user can fix (bad input, unknown id). Its message is safe to
// show: it never contains another company's data, SQL or connection details.
export class ToolProblem extends Error {}

// Lesson 19.10, gap 2: "not found" must look IDENTICAL whether the id doesn't
// exist or belongs to another company, or the difference itself leaks that the
// row exists. With row-level security both cases are simply "no row", and this
// one helper words them the same way.
export const notFound = (thing: string, id: number | string, lookUpWith = "find_products or list_purchase_orders") =>
  new ToolProblem(`No ${thing} ${id} in your shop. Look it up with ${lookUpWith} and try again.`);

// Postgres refused a write because a rule in the schema says no (a CHECK, a
// trigger such as stock_never_below_zero, or a unique key). The tool's own
// checks run first and give the precise message; this is the backstop, worded
// without the database's own text (which can quote values).
export function ruleProblem(error: unknown): ToolProblem | undefined {
  const e = error as { code?: string; constraint?: string } | null;
  if (e?.code === "23514" && e.constraint === "stock_never_below_zero") {
    return new ToolProblem("Not saved: someone else changed this stock at the same moment and it would now go below zero. Check show_stock and try again.");
  }
  if (e?.code === "23514" && (e.constraint === "purchase_order_status_flow" || e.constraint === "lines_change_only_in_draft")) {
    return new ToolProblem("Not saved: this order was changed by someone else at the same moment. Check get_purchase_order and try again.");
  }
  if (e?.code === "23505") return new ToolProblem("Not saved: that already exists (someone may have added it at the same moment). Check and try again.");
  if (e?.code === "23514" || e?.code === "22003") return new ToolProblem("Not saved: a value is outside what the shop's records allow (too big, too small or not allowed). Check the numbers and try again.");
  return undefined;
}

// Postgres error codes we turn into a clear message (never the raw message,
// which can quote row values: "Key (org_id, email)=(...) already exists").
export function describeDbError(error: unknown): "timeout" | "unavailable" {
  const code = (error as { code?: string } | null)?.code;
  if (code === "57014") return "timeout"; // statement_timeout fired
  const message = String((error as Error | null)?.message ?? "");
  if (/timeout/i.test(message)) return "timeout"; // could not connect in time
  return "unavailable";
}
