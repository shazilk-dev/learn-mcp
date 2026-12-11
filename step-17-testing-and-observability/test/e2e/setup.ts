// Runs once, in Node, before the end-to-end tests: builds both test databases
// from the same migration files we deploy, and gives the Worker's role a login.
import pg from "pg";
import { migrate } from "../../scripts/migrations.ts";
import { databaseUrls, WORKER_ROLE_PASSWORD } from "./databases.ts";

export default async function setup(): Promise<void> {
  const { shared, enterprise } = databaseUrls();
  for (const url of [shared, enterprise]) {
    await migrate(url);
    const client = new pg.Client({ connectionString: url });
    await client.connect();
    // Migration 0006 creates app_connector without a login; production sets its
    // password by hand. These are throwaway databases, so a fixed one is fine.
    await client.query(`ALTER ROLE app_connector WITH LOGIN PASSWORD '${WORKER_ROLE_PASSWORD}'`);
    await client.end();
  }
}
