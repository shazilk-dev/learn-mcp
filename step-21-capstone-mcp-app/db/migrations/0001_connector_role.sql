-- 0001: the Worker's least-privilege role (book lessons 19.8 and 19.10).
--
-- Two roles, two jobs:
--   * the OWNER role (neondb_owner, the one in the Neon connection string)
--     runs these migrations and the seed script from my PC. On Neon it is a
--     member of neon_superuser, which has BYPASSRLS: row-level security does
--     not apply to it. Fine for migrations, and exactly why the owner must
--     NEVER be the role the Worker logs in as.
--   * app_connector is the role the Worker uses, through Hyperdrive. Each
--     later migration grants it only what the tools need on each table.
--
-- Why CREATE ROLE here and not in the Neon Console? A role made in the Console
-- is added to neon_superuser and so gets BYPASSRLS, which would quietly switch
-- off every policy. test/sql/roles.test.ts checks this on every run.
--
-- No password here: this file is committed. After migrating a Neon branch, set
-- it in the Neon SQL Editor (PLAN.md Phase 7):
--   ALTER ROLE app_connector WITH LOGIN PASSWORD '<a long random value>';

-- Safety first. Every business table FORCEs row-level security, and every
-- policy is only for app_connector. If the role running these migrations could
-- NOT skip row-level security, it would lock itself out of its own tables (the
-- seed script would stop working). Stop here, before changing anything, if so.
DO $$
BEGIN
  IF NOT (SELECT rolbypassrls OR rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    RAISE EXCEPTION 'The migration role % cannot bypass row-level security, so FORCE would lock it out.', current_user;
  END IF;
END
$$;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_connector') THEN
    -- These are the defaults already; written out so a reader sees them.
    CREATE ROLE app_connector NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
  END IF;
END
$$;

-- Lets the owner switch to the connector inside a transaction (SET LOCAL ROLE),
-- which is how the SQL tests prove what the Worker can and cannot see. It gives
-- the owner nothing new: the connector's rights are a subset of its own.
GRANT app_connector TO CURRENT_USER;

GRANT USAGE ON SCHEMA public TO app_connector;

-- Nobody else may create tables or functions in public (older Postgres
-- versions let every role). Functions the owner creates later are NOT callable
-- by every role: a SECURITY DEFINER function runs with its owner's rights,
-- which here would mean skipping row-level security. This must be the GLOBAL
-- form (no IN SCHEMA): a per-schema default can only add rights, so
-- "IN SCHEMA public REVOKE ... FROM PUBLIC" silently does nothing.
-- test/sql/roles.test.ts checks the app can call no function here.
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
ALTER DEFAULT PRIVILEGES REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;

-- The migration log is the owner's business only.
REVOKE ALL ON schema_migrations FROM PUBLIC;
