-- 0016: year-end sales reports (step 13).
--
-- start_sales_report records ONE row here and starts a Cloudflare Workflow run
-- with the SAME id (report_id = the Workflow instance id). The run reads the
-- year in quarterly pages, builds the report, saves it in this row, waits for
-- an admin's approval and publishes it.
--
-- Why the status lives here and not only in Cloudflare: on the free plan a
-- finished Workflow run is kept for 3 days. This row is the record that lasts,
-- and the only thing get_report_status trusts for "whose report is this".

CREATE TABLE sales_reports (
  org_id         text        NOT NULL CHECK (org_id <> ''),
  report_id      text        NOT NULL CHECK (report_id <> ''),
  year           int         NOT NULL CHECK (year BETWEEN 2000 AND 2100),
  requested_by   text        NOT NULL CHECK (requested_by <> ''),
  status         text        NOT NULL DEFAULT 'running'
                 CHECK (status IN ('running', 'awaiting_approval', 'published', 'refused', 'failed', 'expired')),
  -- What the run is doing now, in plain words ("reading Q2", "waiting for approval").
  current_step   text        NOT NULL DEFAULT 'starting',
  -- The finished report (small: months, top products, top customers). NULL until saved.
  report         jsonb,
  approved_by    text,
  -- Why the run did not publish (refused, failed or expired), in plain words.
  stop_reason    text,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  published_at   timestamptz,
  PRIMARY KEY (org_id, report_id),
  -- A published report always has its content and its approver.
  CHECK (status <> 'published' OR (report IS NOT NULL AND approved_by IS NOT NULL AND published_at IS NOT NULL))
);
COMMENT ON TABLE sales_reports IS 'One year-end sales report run (step 13): who asked, where the Workflow is, the report, who approved it.';

CREATE INDEX sales_reports_latest ON sales_reports (org_id, created_at DESC);

-- At most ONE unfinished report per company and year. A model that retries
-- start_sales_report (a lost reply) gets the run that already exists instead of
-- starting a second Workflow for the same year.
CREATE UNIQUE INDEX sales_reports_one_open_per_year ON sales_reports (org_id, year)
  WHERE status IN ('running', 'awaiting_approval');

ALTER TABLE sales_reports ENABLE ROW LEVEL SECURITY;
ALTER TABLE sales_reports FORCE  ROW LEVEL SECURITY;
CREATE POLICY sales_reports_one_company ON sales_reports FOR ALL TO app_connector
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- Least privilege: reports are never deleted by the Worker.
GRANT SELECT, INSERT, UPDATE ON sales_reports TO app_connector;
REVOKE TRUNCATE ON sales_reports FROM PUBLIC, CURRENT_USER;
