-- 0013: each company's playbook (step 10): sales targets, product terms and
-- sign-off steps. A company admin types them through update_company_playbook;
-- the company-playbook skill shows them as data.
--
-- A company without a row has an empty playbook. The limits here repeat the
-- tool's input schema, so a bug in the code cannot store an oversized one.

CREATE TABLE company_playbook (
  org_id                 text          PRIMARY KEY CHECK (org_id <> ''),
  -- 0 means "no target".
  monthly_revenue_target numeric(14,2) NOT NULL DEFAULT 0 CHECK (monthly_revenue_target >= 0),
  monthly_order_target   int           NOT NULL DEFAULT 0 CHECK (monthly_order_target >= 0),
  product_terms          jsonb         NOT NULL DEFAULT '[]'
    CHECK (jsonb_typeof(product_terms) = 'array' AND jsonb_array_length(product_terms) <= 10 AND length(product_terms::text) <= 4000),
  sign_off_steps         jsonb         NOT NULL DEFAULT '[]'
    CHECK (jsonb_typeof(sign_off_steps) = 'array' AND jsonb_array_length(sign_off_steps) <= 8 AND length(sign_off_steps::text) <= 4000),
  updated_by             text,
  updated_at             timestamptz   NOT NULL DEFAULT now()
);
COMMENT ON TABLE company_playbook IS 'Per-company sales targets, product terms and sign-off steps, typed by an admin. Data only.';

ALTER TABLE company_playbook ENABLE ROW LEVEL SECURITY;
ALTER TABLE company_playbook FORCE  ROW LEVEL SECURITY;
CREATE POLICY company_playbook_one_company ON company_playbook FOR ALL TO app_connector
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

GRANT SELECT, INSERT, UPDATE ON company_playbook TO app_connector;
REVOKE TRUNCATE ON company_playbook FROM PUBLIC, CURRENT_USER;
