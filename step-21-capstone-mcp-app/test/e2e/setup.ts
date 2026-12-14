// Runs once, in Node, before the end-to-end tests: migrates the test database
// with the same files we deploy, and gives the Worker's role a login.
import pg from "pg";
import { migrate } from "../../scripts/migrations.ts";
import { databaseUrl, WORKER_ROLE_PASSWORD } from "./databases.ts";

export default async function setup(): Promise<void> {
  const url = databaseUrl();
  await migrate(url);
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  // Migration 0001 makes app_connector without a login; on Neon I set its
  // password by hand. This is a throwaway database, so a fixed one is fine.
  await client.query(`ALTER ROLE app_connector WITH LOGIN PASSWORD '${WORKER_ROLE_PASSWORD}'`);
  await client.end();
}
