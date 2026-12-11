-- 0009: which database each company lives in (the tenant router reads this).
--
-- No row means the shared tier, so a new company needs nothing here. An
-- enterprise company has a row in the SHARED database (to find its database)
-- and the same row in its DEDICATED database (so that database can confirm it
-- really is that company's). Only the owner writes these rows, with
-- `npm run tenants:set`. The Worker's role can only read its own company's row,
-- so no tool, and nothing a model is told, can change where data goes.

CREATE TABLE tenants (
  org_id     text PRIMARY KEY CHECK (org_id <> ''),
  tier       text NOT NULL CHECK (tier IN ('shared', 'enterprise')),
  -- The Worker binding of the dedicated database, e.g. HYPERDRIVE_ENTERPRISE.
  -- Never plain "HYPERDRIVE", which is the shared database.
  db_binding text CHECK (db_binding ~ '^HYPERDRIVE_[A-Z0-9_]+$'),
  -- Enterprise has a binding; shared has none.
  CHECK ((tier = 'enterprise') = (db_binding IS NOT NULL)),
  -- Two companies can never be pointed at the same dedicated database.
  UNIQUE (db_binding)
);
COMMENT ON TABLE tenants IS 'Isolation tier of each company and, for enterprise, the binding of its own database.';

ALTER TABLE tenants ENABLE ROW LEVEL SECURITY;
ALTER TABLE tenants FORCE  ROW LEVEL SECURITY;
CREATE POLICY tenants_one_company ON tenants FOR ALL TO app_connector
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

GRANT SELECT ON tenants TO app_connector;
REVOKE TRUNCATE ON tenants FROM PUBLIC, CURRENT_USER;
