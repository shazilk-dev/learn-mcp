-- 0006: a least-privilege role for the Worker (book lessons 19.8 and 19.10).
--
-- Two roles, two jobs:
--   * the OWNER role (neondb_owner, the one in your Neon connection string)
--     runs these migrations and the seed script from your PC. On Neon it is a
--     member of neon_superuser, which has BYPASSRLS: row-level security does
--     not apply to it. That is fine for migrations, and it is exactly why the
--     owner must NEVER be the role the Worker logs in as.
--   * app_connector is the role the Worker uses, through Hyperdrive. It can
--     read business rows and add orders, nothing else: it can't change the
--     schema, can't skip row-level security, can't TRUNCATE, can't delete.
--
-- Why create it with SQL and not in the Neon Console? A role made in the
-- Console (or the Neon API) is added to neon_superuser and so gets BYPASSRLS,
-- which would quietly switch off every policy in 0007. A role made with
-- CREATE ROLE gets only what we grant below. test/sql/isolation.test.ts
-- checks this on every run.
--
-- No password here: this file is committed. After migrating a branch, set the
-- password yourself in the Neon SQL Editor (see the step's NOTES.md):
--   ALTER ROLE app_connector WITH LOGIN PASSWORD '<openssl rand -base64 32>';

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_connector') THEN
    -- Defaults are already the safe ones (NOSUPERUSER NOCREATEDB NOCREATEROLE
    -- NOBYPASSRLS); we write the important ones out so a reader sees them.
    CREATE ROLE app_connector NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
  END IF;
END
$$;

-- Lets the owner switch to the connector inside a transaction (SET LOCAL ROLE),
-- which is how the SQL tests prove what the connector can and cannot see. It
-- gives the owner nothing new: the connector's rights are a subset of its own.
GRANT app_connector TO CURRENT_USER;

-- Reach the two schemas, and nothing else in them by default.
GRANT USAGE ON SCHEMA public, staging TO app_connector;

-- Read every company table (the tools only ever read their own company's rows;
-- 0007 makes the database enforce that).
GRANT SELECT ON customers, categories, products, orders, order_items TO app_connector;
GRANT SELECT ON staging.flat_sales, staging.sales_1nf, staging.orders_2nf, staging.order_lines_2nf TO app_connector;

-- create_order adds an order and its lines. No UPDATE or DELETE: no tool
-- changes or removes orders yet, so the role can't either.
GRANT INSERT ON orders, order_items TO app_connector;

-- Lesson 19.10, gap 3: row-level security does NOT apply to TRUNCATE, which
-- empties a whole table in one go. Nobody gets it, not even the owner (the
-- owner could grant it back on purpose; it can't happen by accident).
REVOKE TRUNCATE ON customers, categories, products, orders, order_items FROM PUBLIC, CURRENT_USER;
REVOKE TRUNCATE ON staging.flat_sales, staging.sales_1nf, staging.orders_2nf, staging.order_lines_2nf FROM PUBLIC, CURRENT_USER;

-- The migration log is the owner's business only.
REVOKE ALL ON schema_migrations FROM PUBLIC;

-- Nobody else may create tables or functions in public (older Postgres
-- versions allowed every role to). And functions created later are NOT
-- callable by every role by default; a SECURITY DEFINER function runs with its
-- owner's rights, which here would mean skipping row-level security.
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
ALTER DEFAULT PRIVILEGES IN SCHEMA public, staging REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
