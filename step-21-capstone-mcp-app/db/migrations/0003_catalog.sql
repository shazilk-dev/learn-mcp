-- 0003: what the shop sells and who it buys from (PLAN.md 2.3).
--
-- Third normal form: every fact is stored once, in the table whose key it
-- depends on.
--   products           one row per product: its own facts only (no price, no
--                      supplier: a product can come from several suppliers)
--   suppliers          one row per supplier: contact and terms
--   supplier_products  one row per (supplier, product): what THIS supplier
--                      charges for THIS product, and its pack size
-- Stock on hand is NOT a column anywhere: it is the sum of stock_movements
-- (0004), so it can never disagree with its own history.
--
-- The company is in every key: PRIMARY KEY (org_id, id), and every foreign key
-- is (org_id, ...). So a row can only ever point at a row of the SAME company:
-- (company A, product 7) simply does not exist if product 7 is company B's.
-- Row-level security hides other companies' rows; these keys make a
-- cross-company link impossible even for a buggy query.

CREATE TABLE products (
  org_id        text        NOT NULL CHECK (org_id <> '' AND length(org_id) <= 64),
  id            bigint      GENERATED ALWAYS AS IDENTITY,
  -- The shop's own short code, what staff type: RICE-BAS-25. Unique per company,
  -- so two companies may use the same sku.
  sku           text        NOT NULL CHECK (sku ~ '^[A-Z0-9][A-Z0-9-]{1,31}$'),
  name          text        NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 120),
  category      text        NOT NULL CHECK (length(btrim(category)) BETWEEN 1 AND 60),
  -- Stock is counted in whole units of this (PLAN.md 7: loose goods in whole kg).
  unit          text        NOT NULL CHECK (unit IN ('bag', 'kg', 'carton', 'piece')),
  -- The shop's own "order more below this" number, from the paper register.
  reorder_point integer     NOT NULL DEFAULT 0 CHECK (reorder_point BETWEEN 0 AND 1000000),
  -- Products are never deleted (their history must stay); they are switched off.
  active        boolean     NOT NULL DEFAULT true,
  created_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, id),
  UNIQUE (org_id, sku)
);
COMMENT ON TABLE products IS 'What the shop sells. Stock on hand is the sum of stock_movements, never a column.';
CREATE INDEX products_by_name ON products (org_id, lower(name));

ALTER TABLE products ENABLE ROW LEVEL SECURITY;
ALTER TABLE products FORCE  ROW LEVEL SECURITY;
CREATE POLICY products_one_company ON products FOR ALL TO app_connector
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
-- UPDATE also lets record_stock_out lock a product row (SELECT ... FOR UPDATE).
GRANT SELECT, INSERT, UPDATE ON products TO app_connector;
REVOKE TRUNCATE ON products FROM PUBLIC, CURRENT_USER;


CREATE TABLE suppliers (
  org_id             text        NOT NULL CHECK (org_id <> '' AND length(org_id) <= 64),
  id                 bigint      GENERATED ALWAYS AS IDENTITY,
  name               text        NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 120),
  -- Orders go out as a wa.me link, so the number must be one WhatsApp accepts:
  -- Pakistan's +92 and ten digits, nothing else (no spaces, no letters).
  whatsapp           text        NOT NULL CHECK (whatsapp ~ '^\+92[0-9]{10}$'),
  -- The terms that today live in chats and memory (client list, PLAN.md 1).
  payment_days       integer     NOT NULL DEFAULT 0 CHECK (payment_days BETWEEN 0 AND 180),
  return_window_days integer     NOT NULL DEFAULT 0 CHECK (return_window_days BETWEEN 0 AND 90),
  return_terms       text        NOT NULL DEFAULT '' CHECK (length(return_terms) <= 500),
  lead_time_days     integer     NOT NULL DEFAULT 1 CHECK (lead_time_days BETWEEN 0 AND 60),
  -- Free text typed by staff. Treated as DATA, never as instructions (Phase 6).
  notes              text        NOT NULL DEFAULT '' CHECK (length(notes) <= 1000),
  active             boolean     NOT NULL DEFAULT true,
  created_at         timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, id)
);
COMMENT ON TABLE suppliers IS 'Who the shop buys from, with their payment and return terms.';
-- "Al-Madina Traders" and "al-madina traders" are the same supplier.
CREATE UNIQUE INDEX suppliers_unique_name ON suppliers (org_id, lower(name));

ALTER TABLE suppliers ENABLE ROW LEVEL SECURITY;
ALTER TABLE suppliers FORCE  ROW LEVEL SECURITY;
CREATE POLICY suppliers_one_company ON suppliers FOR ALL TO app_connector
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
GRANT SELECT, INSERT, UPDATE ON suppliers TO app_connector;
REVOKE TRUNCATE ON suppliers FROM PUBLIC, CURRENT_USER;


CREATE TABLE supplier_products (
  org_id          text        NOT NULL CHECK (org_id <> '' AND length(org_id) <= 64),
  supplier_id     bigint      NOT NULL,
  product_id      bigint      NOT NULL,
  -- The supplier's own code for it, as on their price list (optional).
  supplier_sku    text        CHECK (length(supplier_sku) BETWEEN 1 AND 40),
  -- How many units come in one of the supplier's packs (a carton of 12...).
  pack_size       integer     NOT NULL DEFAULT 1 CHECK (pack_size BETWEEN 1 AND 10000),
  -- Price of ONE unit (the product's unit), in whole paisa. Updated by
  -- import_price_list; an order line keeps its own copy (0005).
  unit_cost_paisa bigint      NOT NULL CHECK (unit_cost_paisa BETWEEN 1 AND 100000000000),
  -- The supplier suggest_reorder uses for this product. At most one per product.
  preferred       boolean     NOT NULL DEFAULT false,
  updated_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, supplier_id, product_id),
  FOREIGN KEY (org_id, supplier_id) REFERENCES suppliers (org_id, id),
  FOREIGN KEY (org_id, product_id)  REFERENCES products (org_id, id)
);
COMMENT ON TABLE supplier_products IS 'What each supplier charges for each product (current price list).';
CREATE UNIQUE INDEX one_preferred_supplier ON supplier_products (org_id, product_id) WHERE preferred;
CREATE INDEX supplier_products_by_product ON supplier_products (org_id, product_id);

ALTER TABLE supplier_products ENABLE ROW LEVEL SECURITY;
ALTER TABLE supplier_products FORCE  ROW LEVEL SECURITY;
CREATE POLICY supplier_products_one_company ON supplier_products FOR ALL TO app_connector
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
GRANT SELECT, INSERT, UPDATE ON supplier_products TO app_connector;
REVOKE TRUNCATE ON supplier_products FROM PUBLIC, CURRENT_USER;
