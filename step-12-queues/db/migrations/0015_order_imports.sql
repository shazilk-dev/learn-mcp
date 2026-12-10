-- 0015: bulk order imports (step 12).
--
-- bulk_import_orders records ONE row in `imports` and puts the CSV rows on a
-- queue. The queue consumer writes one row in `import_rows` for every CSV row
-- it has dealt with, in the SAME transaction as the order it created.
--
-- The key (org_id, import_id, row_no) is what makes a queue safe: a queue may
-- deliver the same message twice, and the database itself refuses a second
-- record for the same CSV row, so it can never become a second order.

CREATE TABLE imports (
  org_id         text        NOT NULL CHECK (org_id <> ''),
  import_id      text        NOT NULL CHECK (import_id <> ''),
  created_by     text        NOT NULL,
  -- A fingerprint of the CSV, so the same file sent twice (a model that retries
  -- after a lost reply) is recognised instead of imported twice.
  csv_sha256     text        NOT NULL,
  total_rows     int         NOT NULL CHECK (total_rows BETWEEN 1 AND 500),
  -- Set when the import was stopped (for example the user lost the right to
  -- import). Rows not written by then are never written.
  refused_reason text,
  created_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, import_id)
);
COMMENT ON TABLE imports IS 'One bulk order import (step 12): who started it, how many rows, and why it was stopped if it was.';

CREATE INDEX imports_by_user ON imports (org_id, created_by, created_at DESC);

CREATE TABLE import_rows (
  org_id    text NOT NULL CHECK (org_id <> ''),
  import_id text NOT NULL,
  row_no    int  NOT NULL CHECK (row_no > 0),
  status    text NOT NULL CHECK (status IN ('imported', 'failed')),
  order_id  text,
  reason    text,
  PRIMARY KEY (org_id, import_id, row_no),
  FOREIGN KEY (org_id, import_id) REFERENCES imports (org_id, import_id) ON DELETE CASCADE,
  CHECK ((status = 'imported' AND order_id IS NOT NULL AND reason IS NULL)
      OR (status = 'failed'   AND order_id IS NULL     AND reason IS NOT NULL))
);
COMMENT ON TABLE import_rows IS 'What happened to each CSV row of an import: the order it became, or why it failed.';

ALTER TABLE imports ENABLE ROW LEVEL SECURITY;
ALTER TABLE imports FORCE  ROW LEVEL SECURITY;
CREATE POLICY imports_one_company ON imports FOR ALL TO app_connector
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE import_rows ENABLE ROW LEVEL SECURITY;
ALTER TABLE import_rows FORCE  ROW LEVEL SECURITY;
CREATE POLICY import_rows_one_company ON import_rows FOR ALL TO app_connector
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- Least privilege: a row's outcome is written once and never changed.
GRANT SELECT, INSERT, UPDATE ON imports     TO app_connector;
GRANT SELECT, INSERT         ON import_rows TO app_connector;
REVOKE TRUNCATE ON imports, import_rows FROM PUBLIC, CURRENT_USER;
