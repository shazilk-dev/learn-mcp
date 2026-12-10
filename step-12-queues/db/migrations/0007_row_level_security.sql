-- 0007: row-level security on every table that holds company rows
-- (book lessons 19.8 and 19.9).
--
-- For each table:
--   ENABLE ROW LEVEL SECURITY  -> Postgres now filters every query on it. With
--                                 no policy at all, nobody sees any row.
--   FORCE ROW LEVEL SECURITY   -> ...even the table's OWNER. (On Neon the owner
--                                 also has BYPASSRLS, so FORCE can't stop it;
--                                 it stops any other owning role, and says
--                                 clearly what we mean.)
--   CREATE POLICY ... TO app_connector
--       USING      (...)  which existing rows a query may SEE, UPDATE or DELETE
--       WITH CHECK (...)  which rows a query may WRITE (INSERT, or UPDATE to)
--
-- current_setting('app.tenant_id', true) is the company that db.forTenant set
-- for THIS transaction. The `true` means "return NULL if it isn't set" instead
-- of an error. org_id = NULL is never true, so a query with no company set sees
-- no rows and can write none: the database FAILS CLOSED.
--
-- Postgres would copy USING into WITH CHECK if we left it out; we write it out
-- anyway so every reader (and the role check in the tests) can see both rules.
-- `TO app_connector` names the one role the policy is for: a policy without TO
-- applies to every role, and permissive policies add up with OR, so a careless
-- second policy could open the table to everyone.

-- Safety first. FORCE makes the policies apply to the tables' owner too, and
-- the policies below are only for app_connector. So if the role running this
-- migration could NOT skip row-level security, it would lock itself out of its
-- own tables (the seed script would stop working). On Neon the owner role is
-- in neon_superuser and skips it; this check stops here, before changing
-- anything, if that is ever not true. Check it yourself in the SQL Editor:
--   SELECT rolbypassrls FROM pg_roles WHERE rolname = current_user;
DO $$
BEGIN
  IF NOT (SELECT rolbypassrls OR rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    RAISE EXCEPTION 'The migration role % cannot bypass row-level security, so FORCE would lock it out. Ask in the step thread before continuing.', current_user;
  END IF;
END
$$;

-- public: the business tables
ALTER TABLE customers   ENABLE ROW LEVEL SECURITY;
ALTER TABLE customers   FORCE  ROW LEVEL SECURITY;
CREATE POLICY customers_one_company ON customers FOR ALL TO app_connector
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE categories  ENABLE ROW LEVEL SECURITY;
ALTER TABLE categories  FORCE  ROW LEVEL SECURITY;
CREATE POLICY categories_one_company ON categories FOR ALL TO app_connector
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE products    ENABLE ROW LEVEL SECURITY;
ALTER TABLE products    FORCE  ROW LEVEL SECURITY;
CREATE POLICY products_one_company ON products FOR ALL TO app_connector
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE orders      ENABLE ROW LEVEL SECURITY;
ALTER TABLE orders      FORCE  ROW LEVEL SECURITY;
CREATE POLICY orders_one_company ON orders FOR ALL TO app_connector
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE order_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE order_items FORCE  ROW LEVEL SECURITY;
CREATE POLICY order_items_one_company ON order_items FOR ALL TO app_connector
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- staging: the old spreadsheet and its 1NF/2NF steps, read by compare_designs.
-- They hold company rows too, so they get exactly the same guard.
ALTER TABLE staging.flat_sales      ENABLE ROW LEVEL SECURITY;
ALTER TABLE staging.flat_sales      FORCE  ROW LEVEL SECURITY;
CREATE POLICY flat_sales_one_company ON staging.flat_sales FOR ALL TO app_connector
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE staging.sales_1nf       ENABLE ROW LEVEL SECURITY;
ALTER TABLE staging.sales_1nf       FORCE  ROW LEVEL SECURITY;
CREATE POLICY sales_1nf_one_company ON staging.sales_1nf FOR ALL TO app_connector
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE staging.orders_2nf      ENABLE ROW LEVEL SECURITY;
ALTER TABLE staging.orders_2nf      FORCE  ROW LEVEL SECURITY;
CREATE POLICY orders_2nf_one_company ON staging.orders_2nf FOR ALL TO app_connector
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE staging.order_lines_2nf ENABLE ROW LEVEL SECURITY;
ALTER TABLE staging.order_lines_2nf FORCE  ROW LEVEL SECURITY;
CREATE POLICY order_lines_2nf_one_company ON staging.order_lines_2nf FOR ALL TO app_connector
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
