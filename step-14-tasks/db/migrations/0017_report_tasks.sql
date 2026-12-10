-- 0017: sales reports as MCP tasks (step 14).
--
-- Step 13 reported one calendar year. Step 14 reports any period of 1 to 36
-- whole months, shows progress, can wait for the starter to confirm a long
-- period, and can be cancelled. The row is still the record: a task id is the
-- report_id, and tasks/get reads this row (any copy of the Worker can).
--
-- Rows that step 13 left behind (in a branch copied from step 13) are given
-- their period: January of their year, 12 months.

ALTER TABLE sales_reports
  ADD COLUMN from_month date,
  ADD COLUMN months     int,
  -- 0 to 100: how much of the period has been read (100 once the report is saved).
  ADD COLUMN progress   smallint NOT NULL DEFAULT 0;

UPDATE sales_reports SET from_month = make_date(year, 1, 1), months = 12 WHERE from_month IS NULL;
UPDATE sales_reports SET progress = 100 WHERE report IS NOT NULL;

ALTER TABLE sales_reports
  ALTER COLUMN from_month SET NOT NULL,
  ALTER COLUMN months     SET NOT NULL,
  ADD CONSTRAINT sales_reports_months_range  CHECK (months BETWEEN 1 AND 36),
  -- Whole months only: the period starts on the 1st.
  ADD CONSTRAINT sales_reports_whole_months  CHECK (extract(day FROM from_month) = 1),
  -- year stays (step 13's tools show it): the year the period starts in.
  ADD CONSTRAINT sales_reports_year_matches  CHECK (year = extract(year FROM from_month)),
  ADD CONSTRAINT sales_reports_progress_range CHECK (progress BETWEEN 0 AND 100);

-- Two new states: awaiting_confirmation (a period longer than 12 months waits
-- for its starter's yes) and cancelled (by a person, or because the starter
-- left the company while it waited).
ALTER TABLE sales_reports DROP CONSTRAINT sales_reports_status_check;
ALTER TABLE sales_reports ADD CONSTRAINT sales_reports_status_check
  CHECK (status IN ('running', 'awaiting_confirmation', 'awaiting_approval', 'published', 'refused', 'failed', 'expired', 'cancelled'));
-- A cancelled report always says why.
ALTER TABLE sales_reports ADD CONSTRAINT sales_reports_cancel_has_reason
  CHECK (status <> 'cancelled' OR stop_reason IS NOT NULL);

-- At most ONE open report per company and PERIOD (was: per year). A retried
-- start returns the open one instead of starting a second Workflow.
DROP INDEX sales_reports_one_open_per_year;
CREATE UNIQUE INDEX sales_reports_one_open_per_period ON sales_reports (org_id, from_month, months)
  WHERE status IN ('running', 'awaiting_confirmation', 'awaiting_approval');

COMMENT ON TABLE sales_reports IS 'One sales report run (steps 13 and 14): who asked, the period, where the Workflow is, the report, who approved it. Also the record behind each MCP task.';

-- Row-level security and the grants are unchanged (forced RLS, one company per
-- transaction; SELECT, INSERT, UPDATE only: the Worker never deletes a report).
