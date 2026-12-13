-- 0002: each company's own settings (PLAN.md 2.3).
--
-- How every business table in this project is guarded (the same five lines
-- follow each CREATE TABLE in every migration, so no table ever exists without
-- them, even for a moment):
--   ENABLE ROW LEVEL SECURITY  Postgres filters every query on the table. With
--                              no policy at all, nobody sees any row.
--   FORCE ROW LEVEL SECURITY   ...even the table's owner (unless, like Neon's
--                              owner, it has BYPASSRLS).
--   CREATE POLICY ... TO app_connector
--       USING      which existing rows a query may SEE, UPDATE or DELETE
--       WITH CHECK which rows a query may WRITE (INSERT, or UPDATE to)
--   GRANT only the verbs the tools need. REVOKE TRUNCATE, because row-level
--   security does not apply to TRUNCATE (lesson 19.10, gap 3).
--
-- current_setting('app.tenant_id', true) is the company that db.forTenant set
-- for THIS transaction. `true` means "NULL if not set" instead of an error, and
-- org_id = NULL is never true, so with no company set a query sees nothing and
-- writes nothing: the database fails closed.
--
-- A company without a row here uses the defaults (the same as src/settings.ts).

CREATE TABLE company_settings (
  org_id                text        PRIMARY KEY CHECK (org_id <> '' AND length(org_id) <= 64),
  -- Orders above this total need the OWNER, not a manager. Whole paisa
  -- (Rs 1 = 100 paisa), so money never has rounding errors. Default Rs 100,000.
  approval_limit_paisa  bigint      NOT NULL DEFAULT 10000000 CHECK (approval_limit_paisa BETWEEN 0 AND 100000000000),
  -- Used for "today", closing time and reminder times. The tool checks the name
  -- is a real time zone; this pattern only keeps junk out.
  time_zone             text        NOT NULL DEFAULT 'Asia/Karachi' CHECK (time_zone ~ '^[A-Za-z_]+(/[A-Za-z0-9_+-]+){0,2}$'),
  -- "Low" = fewer days of stock left than the supplier's lead time plus these days.
  low_stock_safety_days integer     NOT NULL DEFAULT 3 CHECK (low_stock_safety_days BETWEEN 0 AND 30),
  updated_by            text        CHECK (length(updated_by) <= 64),
  updated_at            timestamptz NOT NULL DEFAULT now()
);
COMMENT ON TABLE company_settings IS 'Per-company settings. One row per company that changed a default.';

ALTER TABLE company_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE company_settings FORCE  ROW LEVEL SECURITY;
CREATE POLICY company_settings_one_company ON company_settings FOR ALL TO app_connector
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
GRANT SELECT, INSERT, UPDATE ON company_settings TO app_connector;
REVOKE TRUNCATE ON company_settings FROM PUBLIC, CURRENT_USER;
