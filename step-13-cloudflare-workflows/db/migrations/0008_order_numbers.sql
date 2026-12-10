-- 0008: what create_order needs.

-- Each company numbers its own orders: SO-0210, SO-0211... This table keeps the
-- next number per company. create_order takes a number with
--   UPDATE order_counters SET next_no = next_no + 1 ... RETURNING ...
-- which locks that company's row until the transaction ends, so two orders
-- created at the same moment can never get the same number. The row is
-- created the first time a company creates an order (see src/orders.ts).
CREATE TABLE order_counters (
  org_id  text PRIMARY KEY,           -- the company is the whole key
  next_no int  NOT NULL CHECK (next_no > 0)
);
COMMENT ON TABLE order_counters IS 'Next order number per company, used by create_order.';

ALTER TABLE order_counters ENABLE ROW LEVEL SECURITY;
ALTER TABLE order_counters FORCE  ROW LEVEL SECURITY;
CREATE POLICY order_counters_one_company ON order_counters FOR ALL TO app_connector
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

GRANT SELECT, INSERT, UPDATE ON order_counters TO app_connector;
REVOKE TRUNCATE ON order_counters FROM PUBLIC, CURRENT_USER;

-- Who created an order, so a client can always answer "who entered this?".
-- The demo orders were imported, so theirs stays NULL.
ALTER TABLE orders ADD COLUMN created_by text;
COMMENT ON COLUMN orders.created_by IS 'User id of whoever created the order with create_order; NULL for imported orders.';

-- list_orders pages newest first: ORDER BY order_date DESC, order_id DESC,
-- always inside one company. This index has exactly that order, so each page
-- is a short walk along the index, on page 1 or page 200.
CREATE INDEX orders_newest_first ON orders (org_id, order_date DESC, order_id DESC);
