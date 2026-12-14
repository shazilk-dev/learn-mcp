// Where the end-to-end tests' database is: the same DATABASE_URL (the OWNER's
// string) as the SQL tests, so one throwaway Postgres serves both.
export const WORKER_ROLE_PASSWORD = "e2e-only-password-for-a-local-database";

export function databaseUrl(): string {
  const url = process.env.DATABASE_URL ?? "postgres://postgres:postgres@localhost:5432/postgres";
  // These tests give the Worker's role a login and write rows, so they refuse
  // to run against anything but a database on this machine (never Neon).
  const host = new URL(url).hostname;
  if (host !== "localhost" && host !== "127.0.0.1") throw new Error(`The end-to-end tests only run against a local Postgres, not ${host}.`);
  return url;
}

// The same database, signed in as the Worker's least-privilege role.
export function asWorkerRole(url: string): string {
  const u = new URL(url);
  u.username = "app_connector";
  u.password = WORKER_ROLE_PASSWORD;
  return u.toString();
}
