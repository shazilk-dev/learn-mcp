// Where the end-to-end tests' two databases are. Same variables as the SQL
// tests (DATABASE_URL, DATABASE_URL_ENTERPRISE: the OWNER's strings).
export const WORKER_ROLE_PASSWORD = "e2e-only-password-for-a-local-database";

export function databaseUrls() {
  const shared = process.env.DATABASE_URL ?? "postgres://postgres:postgres@localhost:5432/shared";
  const enterprise = process.env.DATABASE_URL_ENTERPRISE ?? "postgres://postgres:postgres@localhost:5432/enterprise";
  // These tests change a role's password and write rows, so they refuse to run
  // against anything but a database on this machine (never Neon).
  for (const url of [shared, enterprise]) {
    const host = new URL(url).hostname;
    if (host !== "localhost" && host !== "127.0.0.1") throw new Error(`The end-to-end tests only run against a local Postgres, not ${host}.`);
  }
  return { shared, enterprise };
}

// The same database, signed in as the Worker's least-privilege role.
export function asWorkerRole(url: string): string {
  const u = new URL(url);
  u.username = "app_connector";
  u.password = WORKER_ROLE_PASSWORD;
  return u.toString();
}
