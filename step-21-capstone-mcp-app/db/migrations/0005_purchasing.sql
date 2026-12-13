-- 0005: purchase orders, deliveries, reminders and price-list imports
-- (PLAN.md 2.3).
--
-- The order's life:  draft -> submitted -> approved -> partially_received -> received
--                                     \-> rejected
--                    (draft, submitted, approved, partially_received) -> cancelled
-- The tools move an order along this path; two triggers below make the
-- database refuse any other move, and any change to an order's lines once it
-- has left draft. So a bug in a tool (or in the Phase 5 Workflow) can't approve
-- a draft nobody submitted, or change what was approved.

-- Each company numbers its own orders: PO-0001, PO-0002... add_to_order takes a
-- number with UPDATE ... SET next_no = next_no + 1 RETURNING, which locks the
-- company's row until the transaction ends, so two new drafts at the same
-- moment can never get the same number.
CREATE TABLE order_counters (
  org_id  text    PRIMARY KEY CHECK (org_id <> '' AND length(org_id) <= 64),
  next_no integer NOT NULL CHECK (next_no > 0)
);
COMMENT ON TABLE order_counters IS 'Next purchase-order number per company.';

ALTER TABLE order_counters ENABLE ROW LEVEL SECURITY;
ALTER TABLE order_counters FORCE  ROW LEVEL SECURITY;
CREATE POLICY order_counters_one_company ON order_counters FOR ALL TO app_connector
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
GRANT SELECT, INSERT, UPDATE ON order_counters TO app_connector;
REVOKE TRUNCATE ON order_counters FROM PUBLIC, CURRENT_USER;


CREATE TABLE purchase_orders (
  org_id               text        NOT NULL CHECK (org_id <> '' AND length(org_id) <= 64),
  id                   bigint      GENERATED ALWAYS AS IDENTITY,
  po_number            text        NOT NULL CHECK (po_number ~ '^PO-[0-9]{4,9}$'),
  supplier_id          bigint      NOT NULL,
  status               text        NOT NULL DEFAULT 'draft'
                                   CHECK (status IN ('draft', 'submitted', 'approved', 'rejected', 'partially_received', 'received', 'cancelled')),
  note                 text        NOT NULL DEFAULT '' CHECK (length(note) <= 500),
  -- Who did each step and when. User ids only (names come from sign-in).
  created_by           text        NOT NULL CHECK (created_by <> '' AND length(created_by) <= 64),
  created_at           timestamptz NOT NULL DEFAULT now(),
  submitted_by         text        CHECK (length(submitted_by) BETWEEN 1 AND 64),
  submitted_at         timestamptz,
  approved_by          text        CHECK (length(approved_by) BETWEEN 1 AND 64),
  approved_at          timestamptz,
  rejected_by          text        CHECK (length(rejected_by) BETWEEN 1 AND 64),
  rejected_at          timestamptz,
  reject_reason        text        CHECK (length(reject_reason) BETWEEN 1 AND 300),
  cancelled_by         text        CHECK (length(cancelled_by) BETWEEN 1 AND 64),
  cancelled_at         timestamptz,
  cancel_reason        text        CHECK (length(cancel_reason) BETWEEN 1 AND 300),
  -- Set at approval from the supplier's lead time; the Workflow's "due" date.
  expected_on          date,
  -- The Phase 5 Workflow run for this order: org-<orgId>-po-<id> (Workflow ids
  -- allow letters, digits, - and _ only, up to 100 characters).
  workflow_instance_id text        CHECK (workflow_instance_id ~ '^[a-zA-Z0-9_][a-zA-Z0-9_-]{0,99}$'),
  PRIMARY KEY (org_id, id),
  UNIQUE (org_id, po_number),
  FOREIGN KEY (org_id, supplier_id) REFERENCES suppliers (org_id, id),
  -- Each status carries the facts it needs.
  CONSTRAINT submitted_has_submitter CHECK (status IN ('draft', 'cancelled') OR submitted_by IS NOT NULL),
  CONSTRAINT approved_has_approver   CHECK (status NOT IN ('approved', 'partially_received', 'received') OR approved_by IS NOT NULL),
  CONSTRAINT rejected_has_reason     CHECK (status <> 'rejected' OR (rejected_by IS NOT NULL AND reject_reason IS NOT NULL)),
  CONSTRAINT cancelled_has_canceller CHECK (status <> 'cancelled' OR cancelled_by IS NOT NULL),
  CONSTRAINT who_and_when_together   CHECK (
        (submitted_by IS NULL) = (submitted_at IS NULL)
    AND (approved_by  IS NULL) = (approved_at  IS NULL)
    AND (rejected_by  IS NULL) = (rejected_at  IS NULL)
    AND (cancelled_by IS NULL) = (cancelled_at IS NULL))
);
COMMENT ON TABLE purchase_orders IS 'Orders to suppliers. Totals are computed from the lines, never stored.';
-- One open draft per supplier per company: add_to_order adds to it instead of
-- starting a second one (and two people adding at once can't make two).
CREATE UNIQUE INDEX one_open_draft_per_supplier ON purchase_orders (org_id, supplier_id) WHERE status = 'draft';
CREATE INDEX purchase_orders_by_status ON purchase_orders (org_id, status, created_at DESC);

ALTER TABLE purchase_orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE purchase_orders FORCE  ROW LEVEL SECURITY;
CREATE POLICY purchase_orders_one_company ON purchase_orders FOR ALL TO app_connector
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
-- No DELETE: an order that should not go ahead is cancelled, and the record stays.
GRANT SELECT, INSERT, UPDATE ON purchase_orders TO app_connector;
REVOKE TRUNCATE ON purchase_orders FROM PUBLIC, CURRENT_USER;

-- Only these status moves are allowed (staying in the same status is always
-- allowed, for example to record the Workflow id).
CREATE FUNCTION purchase_order_status_flow() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.org_id <> OLD.org_id OR NEW.id <> OLD.id OR NEW.po_number <> OLD.po_number OR NEW.supplier_id <> OLD.supplier_id THEN
    RAISE EXCEPTION 'An order''s company, number and supplier never change.'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'purchase_order_status_flow';
  END IF;
  IF NEW.status = OLD.status OR (OLD.status, NEW.status) IN (
       ('draft', 'submitted'), ('draft', 'cancelled'),
       ('submitted', 'approved'), ('submitted', 'rejected'), ('submitted', 'cancelled'),
       ('approved', 'partially_received'), ('approved', 'received'), ('approved', 'cancelled'),
       ('partially_received', 'received'), ('partially_received', 'cancelled')) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'An order can''t go from % to %.', OLD.status, NEW.status
    USING ERRCODE = 'check_violation', CONSTRAINT = 'purchase_order_status_flow';
END
$$;
CREATE TRIGGER purchase_order_status_flow
  BEFORE UPDATE ON purchase_orders
  FOR EACH ROW EXECUTE FUNCTION purchase_order_status_flow();


CREATE TABLE purchase_order_lines (
  org_id          text    NOT NULL CHECK (org_id <> '' AND length(org_id) <= 64),
  po_id           bigint  NOT NULL,
  product_id      bigint  NOT NULL,
  qty_ordered     integer NOT NULL CHECK (qty_ordered BETWEEN 1 AND 1000000),
  -- The price when the line was added, kept even if the price list changes
  -- later: the order says what was agreed. Whole paisa.
  unit_cost_paisa bigint  NOT NULL CHECK (unit_cost_paisa BETWEEN 0 AND 100000000000),
  -- One line per product per order (adding the same product again adds to it).
  -- How much has arrived is NOT stored here: it is the sum of delivery_lines,
  -- so it can't disagree with the deliveries.
  PRIMARY KEY (org_id, po_id, product_id),
  FOREIGN KEY (org_id, po_id)      REFERENCES purchase_orders (org_id, id),
  FOREIGN KEY (org_id, product_id) REFERENCES products (org_id, id)
);
COMMENT ON TABLE purchase_order_lines IS 'What an order asks for, at the price agreed when it was added.';

ALTER TABLE purchase_order_lines ENABLE ROW LEVEL SECURITY;
ALTER TABLE purchase_order_lines FORCE  ROW LEVEL SECURITY;
CREATE POLICY purchase_order_lines_one_company ON purchase_order_lines FOR ALL TO app_connector
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
-- DELETE: update_order_line with quantity 0 removes a line from a DRAFT.
GRANT SELECT, INSERT, UPDATE, DELETE ON purchase_order_lines TO app_connector;
REVOKE TRUNCATE ON purchase_order_lines FROM PUBLIC, CURRENT_USER;

-- Lines change only while their order is a draft. FOR SHARE waits if another
-- transaction is submitting the order right now, then reads its new status, so
-- a line can't slip in between "submitted" and the approval.
CREATE FUNCTION lines_change_only_in_draft() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  line   purchase_order_lines;
  status text;
BEGIN
  line := CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
  IF TG_OP = 'UPDATE' AND (NEW.org_id, NEW.po_id, NEW.product_id) IS DISTINCT FROM (OLD.org_id, OLD.po_id, OLD.product_id) THEN
    RAISE EXCEPTION 'A line can''t move to another order or product.'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'lines_change_only_in_draft';
  END IF;
  SELECT po.status INTO status FROM purchase_orders po
  WHERE po.org_id = line.org_id AND po.id = line.po_id
  FOR SHARE;
  -- No order found (missing, or another company's under row-level security):
  -- let the foreign key or the policy give its own error.
  IF status IS NOT NULL AND status <> 'draft' THEN
    RAISE EXCEPTION 'This order is % now; its lines can''t change.', status
      USING ERRCODE = 'check_violation', CONSTRAINT = 'lines_change_only_in_draft';
  END IF;
  RETURN line;
END
$$;
CREATE TRIGGER lines_change_only_in_draft
  BEFORE INSERT OR UPDATE OR DELETE ON purchase_order_lines
  FOR EACH ROW EXECUTE FUNCTION lines_change_only_in_draft();


-- A delivery against an order. One order can arrive in several deliveries.
CREATE TABLE deliveries (
  org_id      text        NOT NULL CHECK (org_id <> '' AND length(org_id) <= 64),
  id          bigint      GENERATED ALWAYS AS IDENTITY,
  po_id       bigint      NOT NULL,
  received_by text        NOT NULL CHECK (received_by <> '' AND length(received_by) <= 64),
  received_at timestamptz NOT NULL DEFAULT now(),
  note        text        NOT NULL DEFAULT '' CHECK (length(note) <= 500),
  PRIMARY KEY (org_id, id),
  FOREIGN KEY (org_id, po_id) REFERENCES purchase_orders (org_id, id)
);
COMMENT ON TABLE deliveries IS 'Goods that arrived against a purchase order.';
CREATE INDEX deliveries_by_order ON deliveries (org_id, po_id);

ALTER TABLE deliveries ENABLE ROW LEVEL SECURITY;
ALTER TABLE deliveries FORCE  ROW LEVEL SECURITY;
CREATE POLICY deliveries_one_company ON deliveries FOR ALL TO app_connector
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
GRANT SELECT, INSERT ON deliveries TO app_connector;
REVOKE TRUNCATE ON deliveries FROM PUBLIC, CURRENT_USER;

CREATE TABLE delivery_lines (
  org_id       text    NOT NULL CHECK (org_id <> '' AND length(org_id) <= 64),
  delivery_id  bigint  NOT NULL,
  product_id   bigint  NOT NULL,
  -- Good units put on the shelf (these become a 'receipt' stock movement).
  qty_received integer NOT NULL DEFAULT 0 CHECK (qty_received BETWEEN 0 AND 1000000),
  -- Arrived but unusable (torn bag, leaking tin): claimed back, not stocked.
  qty_damaged  integer NOT NULL DEFAULT 0 CHECK (qty_damaged BETWEEN 0 AND 1000000),
  -- Missing from the delivery note: claimed back from the supplier.
  qty_short    integer NOT NULL DEFAULT 0 CHECK (qty_short BETWEEN 0 AND 1000000),
  PRIMARY KEY (org_id, delivery_id, product_id),
  FOREIGN KEY (org_id, delivery_id) REFERENCES deliveries (org_id, id),
  FOREIGN KEY (org_id, product_id)  REFERENCES products (org_id, id),
  CONSTRAINT line_says_something CHECK (qty_received + qty_damaged + qty_short > 0)
);
COMMENT ON TABLE delivery_lines IS 'Received, damaged and short units per product in one delivery.';

ALTER TABLE delivery_lines ENABLE ROW LEVEL SECURITY;
ALTER TABLE delivery_lines FORCE  ROW LEVEL SECURITY;
CREATE POLICY delivery_lines_one_company ON delivery_lines FOR ALL TO app_connector
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
GRANT SELECT, INSERT ON delivery_lines TO app_connector;
REVOKE TRUNCATE ON delivery_lines FROM PUBLIC, CURRENT_USER;


-- Things someone must act on, per order: written by the tools and the Phase 5
-- Workflow, read by whats_pending and the dashboard.
CREATE TABLE reminders (
  org_id      text        NOT NULL CHECK (org_id <> '' AND length(org_id) <= 64),
  id          bigint      GENERATED ALWAYS AS IDENTITY,
  po_id       bigint      NOT NULL,
  kind        text        NOT NULL CHECK (kind IN ('approval_pending', 'delivery_due', 'delivery_overdue', 'shortage_claim')),
  -- When it is due: for a shortage claim, the last day of the supplier's return window.
  due_at      timestamptz NOT NULL,
  note        text        NOT NULL DEFAULT '' CHECK (length(note) <= 300),
  created_at  timestamptz NOT NULL DEFAULT now(),
  resolved_at timestamptz,
  resolved_by text        CHECK (length(resolved_by) BETWEEN 1 AND 64),
  PRIMARY KEY (org_id, id),
  FOREIGN KEY (org_id, po_id) REFERENCES purchase_orders (org_id, id),
  CONSTRAINT resolved_when_and_who CHECK (resolved_by IS NULL OR resolved_at IS NOT NULL)
);
COMMENT ON TABLE reminders IS 'Open and resolved follow-ups per purchase order.';
-- At most one OPEN reminder of each kind per order. A Workflow step that is
-- retried inserts with ON CONFLICT DO NOTHING, so a retry never doubles it.
CREATE UNIQUE INDEX one_open_reminder_per_kind ON reminders (org_id, po_id, kind) WHERE resolved_at IS NULL;
CREATE INDEX reminders_open ON reminders (org_id, due_at) WHERE resolved_at IS NULL;

ALTER TABLE reminders ENABLE ROW LEVEL SECURITY;
ALTER TABLE reminders FORCE  ROW LEVEL SECURITY;
CREATE POLICY reminders_one_company ON reminders FOR ALL TO app_connector
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
-- UPDATE: to resolve one. No DELETE: a resolved reminder stays as a record.
GRANT SELECT, INSERT, UPDATE ON reminders TO app_connector;
REVOKE TRUNCATE ON reminders FROM PUBLIC, CURRENT_USER;


-- Who imported which supplier's price list, when, and how it went. The prices
-- themselves land in supplier_products.
CREATE TABLE price_list_imports (
  org_id        text        NOT NULL CHECK (org_id <> '' AND length(org_id) <= 64),
  id            bigint      GENERATED ALWAYS AS IDENTITY,
  supplier_id   bigint      NOT NULL,
  imported_by   text        NOT NULL CHECK (imported_by <> '' AND length(imported_by) <= 64),
  imported_at   timestamptz NOT NULL DEFAULT now(),
  -- A fingerprint of the file, so the same list imported twice is easy to spot.
  csv_sha256    text        NOT NULL CHECK (csv_sha256 ~ '^[0-9a-f]{64}$'),
  rows_applied  integer     NOT NULL CHECK (rows_applied BETWEEN 0 AND 100000),
  rows_rejected integer     NOT NULL CHECK (rows_rejected BETWEEN 0 AND 100000),
  PRIMARY KEY (org_id, id),
  FOREIGN KEY (org_id, supplier_id) REFERENCES suppliers (org_id, id)
);
COMMENT ON TABLE price_list_imports IS 'One row per applied supplier price list.';

ALTER TABLE price_list_imports ENABLE ROW LEVEL SECURITY;
ALTER TABLE price_list_imports FORCE  ROW LEVEL SECURITY;
CREATE POLICY price_list_imports_one_company ON price_list_imports FOR ALL TO app_connector
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
GRANT SELECT, INSERT ON price_list_imports TO app_connector;
REVOKE TRUNCATE ON price_list_imports FROM PUBLIC, CURRENT_USER;
