import { neon } from "@neondatabase/serverless";

// One small shape for "run this SQL with these parameters, give me the rows".
// The Worker fills it with Neon's serverless driver (below); the SQL tests and
// the scripts fill it with node-postgres. The SQL text is identical in both.
export type Row = Record<string, unknown>;
export type Query = (text: string, params: unknown[]) => Promise<Row[]>;

// Neon's driver for Workers sends each query over HTTPS (a plain fetch), so it
// needs no open connection, no pool and no extra setup. One query = one round
// trip. Step 06 swaps this for Hyperdrive, which keeps warm connections.
//
// Parameters ($1, $2...) are sent SEPARATELY from the SQL text, so a value can
// never change what the query does. That is what stops SQL injection.
export function neonQuery(connectionString: string): Query {
  const sql = neon(connectionString);
  return (text, params) => sql.query(text, params) as Promise<Row[]>;
}
