-- 0010: each company's own settings and limits.
--
-- A company without a row uses the defaults below (the same ones as in
-- src/settings.ts). Only admins change them, through update_company_settings.

CREATE TABLE company_settings (
  org_id                  text          PRIMARY KEY CHECK (org_id <> ''),
  -- The currency the company's amounts are in. A label only: nothing is converted.
  currency                text          NOT NULL DEFAULT 'PKR' CHECK (currency ~ '^[A-Z]{3}$'),
  fiscal_year_start_month int           NOT NULL DEFAULT 1 CHECK (fiscal_year_start_month BETWEEN 1 AND 12),
  -- Summary groups with less revenue than this are marked. 0 switches it off.
  sales_threshold         numeric(12,2) NOT NULL DEFAULT 0 CHECK (sales_threshold >= 0),
  -- How many orders the company may create through this server per day (UTC).
  daily_order_limit       int           NOT NULL DEFAULT 100 CHECK (daily_order_limit BETWEEN 1 AND 10000),
  updated_by              text,
  updated_at              timestamptz   NOT NULL DEFAULT now()
);
COMMENT ON TABLE company_settings IS 'Per-company settings and limits. One row per company that changed a default.';

ALTER TABLE company_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE company_settings FORCE  ROW LEVEL SECURITY;
CREATE POLICY company_settings_one_company ON company_settings FOR ALL TO app_connector
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

GRANT SELECT, INSERT, UPDATE ON company_settings TO app_connector;
REVOKE TRUNCATE ON company_settings FROM PUBLIC, CURRENT_USER;

-- The daily limit needs to know WHEN an order was entered (order_date is the
-- business date and may be in the past). Added without a default first, so the
-- existing orders stay NULL instead of all looking as if they were entered today.
ALTER TABLE orders ADD COLUMN created_at timestamptz;
ALTER TABLE orders ALTER COLUMN created_at SET DEFAULT now();
COMMENT ON COLUMN orders.created_at IS 'When the order was entered. NULL for orders that existed before this column.';

-- Counting today''s orders of one company is a short walk along this index.
CREATE INDEX orders_entered ON orders (org_id, created_at) WHERE created_by IS NOT NULL;
