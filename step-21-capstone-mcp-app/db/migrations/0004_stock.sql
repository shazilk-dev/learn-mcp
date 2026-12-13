-- 0004: stock (PLAN.md 2.3, change 1).
--
-- Stock is a LEDGER, like a bank account: every change is a row in
-- stock_movements that is never edited or deleted, and stock on hand is the
-- sum of the rows. So "the register and the shelf differ" can always be traced
-- to the rows that made the difference, and a mistake is fixed by a new row
-- (a count adjustment), never by quietly changing a number.

CREATE TABLE stock_movements (
  org_id     text        NOT NULL CHECK (org_id <> '' AND length(org_id) <= 64),
  id         bigint      GENERATED ALWAYS AS IDENTITY,
  product_id bigint      NOT NULL,
  -- Units in (+) or out (-) of the shop, in the product's unit.
  qty_change integer     NOT NULL CHECK (qty_change <> 0 AND qty_change BETWEEN -1000000 AND 1000000),
  kind       text        NOT NULL CHECK (kind IN ('sale', 'damage', 'own_use', 'receipt', 'count_adjust', 'return_to_supplier', 'opening')),
  -- Where it came from: 'closing-2026-12-12', 'PO-0001', 'count-3'. Short, no free text.
  reference  text        CHECK (length(reference) BETWEEN 1 AND 64),
  created_by text        NOT NULL CHECK (created_by <> '' AND length(created_by) <= 64),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, id),
  FOREIGN KEY (org_id, product_id) REFERENCES products (org_id, id),
  -- A sale can't ADD stock and a delivery can't remove it.
  CONSTRAINT direction_matches_kind CHECK (
       (kind IN ('sale', 'damage', 'own_use', 'return_to_supplier') AND qty_change < 0)
    OR (kind IN ('receipt', 'opening') AND qty_change > 0)
    OR  kind = 'count_adjust')
);
COMMENT ON TABLE stock_movements IS 'Insert-only stock ledger. Stock on hand = sum(qty_change) per product.';
CREATE INDEX stock_movements_by_product ON stock_movements (org_id, product_id, created_at);
CREATE INDEX stock_movements_by_time    ON stock_movements (org_id, created_at);

ALTER TABLE stock_movements ENABLE ROW LEVEL SECURITY;
ALTER TABLE stock_movements FORCE  ROW LEVEL SECURITY;
CREATE POLICY stock_movements_one_company ON stock_movements FOR ALL TO app_connector
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
-- Insert-only for the app: history is never changed or removed.
GRANT SELECT, INSERT ON stock_movements TO app_connector;
REVOKE TRUNCATE ON stock_movements FROM PUBLIC, CURRENT_USER;


-- STOCK NEVER GOES BELOW ZERO (change 1). record_stock_out checks every line
-- first and refuses the whole call with a clear list; this trigger is the
-- database's own backstop, so no bug and no other code path can get past it.
--
-- Why a lock: two people entering sales at the same moment would each see
-- "10 left", each take 8, and leave -6. So before adding up, the trigger locks
-- the product's row. The second transaction waits there until the first one
-- commits; then its sum (a fresh read, under READ COMMITTED) includes the first
-- one's sale, and it is refused. test/sql/stock.test.ts proves this with two
-- real connections.
--
-- Why FOR NO KEY UPDATE and not FOR UPDATE: inserting a movement makes the
-- foreign-key check take a light KEY SHARE lock on the same product row. FOR
-- UPDATE conflicts with KEY SHARE, so two sales started together each waited
-- for the other's foreign-key lock: a deadlock (the concurrency test found it).
-- FOR NO KEY UPDATE still makes two stock-outs queue behind each other, but
-- leaves foreign-key checks alone. record_stock_out (Phase 3) takes the same
-- lock on all its products first, in id order, so two many-line calls queue
-- instead of deadlocking.
--
-- AFTER INSERT ... FOR EACH ROW runs once the whole INSERT has written its
-- rows, so a many-line INSERT is checked with all its lines counted, and one
-- bad line undoes the whole statement.
--
-- It runs with the CALLER's rights (no SECURITY DEFINER), so row-level security
-- still applies inside it. The explicit org_id filter is for the owner (who
-- skips row-level security) when the seed script inserts.
CREATE FUNCTION stock_never_below_zero() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  on_hand bigint;
BEGIN
  -- Adding stock can never make it negative.
  IF NEW.qty_change > 0 THEN
    RETURN NULL;
  END IF;
  PERFORM 1 FROM products WHERE org_id = NEW.org_id AND id = NEW.product_id FOR NO KEY UPDATE;
  SELECT coalesce(sum(qty_change), 0) INTO on_hand
  FROM stock_movements
  WHERE org_id = NEW.org_id AND product_id = NEW.product_id;
  IF on_hand < 0 THEN
    -- Only the product's id goes in the message: no names, no other data.
    RAISE EXCEPTION 'Stock of product % would go below zero (to %).', NEW.product_id, on_hand
      USING ERRCODE = 'check_violation', CONSTRAINT = 'stock_never_below_zero';
  END IF;
  RETURN NULL;
END
$$;
CREATE TRIGGER stock_never_below_zero
  AFTER INSERT ON stock_movements
  FOR EACH ROW EXECUTE FUNCTION stock_never_below_zero();


-- Stock on hand per product, always computed from the ledger.
-- security_invoker = true is ESSENTIAL: a normal view runs with its OWNER's
-- rights, and the owner skips row-level security, so every company would see
-- every company's stock through it. With security_invoker the view runs as the
-- caller (app_connector), and the policies on products and stock_movements
-- apply. test/sql/roles.test.ts fails if this option is ever lost.
CREATE VIEW stock_on_hand WITH (security_invoker = true) AS
SELECT p.org_id,
       p.id AS product_id,
       coalesce(sum(m.qty_change), 0)::bigint AS on_hand
FROM products p
LEFT JOIN stock_movements m ON m.org_id = p.org_id AND m.product_id = p.id
GROUP BY p.org_id, p.id;
COMMENT ON VIEW stock_on_hand IS 'Sum of stock_movements per product. Runs as the caller, so row-level security applies.';
GRANT SELECT ON stock_on_hand TO app_connector;


-- A shelf count: what the register said (expected) against what was on the
-- shelf (counted). record_stock_count adds a count_adjust movement for each
-- difference, with reference 'count-<id>'.
CREATE TABLE stock_counts (
  org_id     text        NOT NULL CHECK (org_id <> '' AND length(org_id) <= 64),
  id         bigint      GENERATED ALWAYS AS IDENTITY,
  counted_by text        NOT NULL CHECK (counted_by <> '' AND length(counted_by) <= 64),
  counted_at timestamptz NOT NULL DEFAULT now(),
  note       text        NOT NULL DEFAULT '' CHECK (length(note) <= 300),
  PRIMARY KEY (org_id, id)
);
COMMENT ON TABLE stock_counts IS 'One shelf count (register against shelf).';
CREATE INDEX stock_counts_by_time ON stock_counts (org_id, counted_at DESC);

ALTER TABLE stock_counts ENABLE ROW LEVEL SECURITY;
ALTER TABLE stock_counts FORCE  ROW LEVEL SECURITY;
CREATE POLICY stock_counts_one_company ON stock_counts FOR ALL TO app_connector
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
GRANT SELECT, INSERT ON stock_counts TO app_connector;
REVOKE TRUNCATE ON stock_counts FROM PUBLIC, CURRENT_USER;

CREATE TABLE stock_count_lines (
  org_id     text    NOT NULL CHECK (org_id <> '' AND length(org_id) <= 64),
  count_id   bigint  NOT NULL,
  product_id bigint  NOT NULL,
  -- What the register said at the moment of the count (a snapshot, kept as it
  -- was: later movements must not change what the count found).
  expected   integer NOT NULL CHECK (expected BETWEEN 0 AND 1000000),
  counted    integer NOT NULL CHECK (counted BETWEEN 0 AND 1000000),
  PRIMARY KEY (org_id, count_id, product_id),
  FOREIGN KEY (org_id, count_id)   REFERENCES stock_counts (org_id, id),
  FOREIGN KEY (org_id, product_id) REFERENCES products (org_id, id)
);
COMMENT ON TABLE stock_count_lines IS 'Expected (register) and counted (shelf) units per product in one count.';

ALTER TABLE stock_count_lines ENABLE ROW LEVEL SECURITY;
ALTER TABLE stock_count_lines FORCE  ROW LEVEL SECURITY;
CREATE POLICY stock_count_lines_one_company ON stock_count_lines FOR ALL TO app_connector
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
GRANT SELECT, INSERT ON stock_count_lines TO app_connector;
REVOKE TRUNCATE ON stock_count_lines FROM PUBLIC, CURRENT_USER;
