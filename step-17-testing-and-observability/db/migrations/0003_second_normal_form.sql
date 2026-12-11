-- 0003: SECOND NORMAL FORM (2NF)
--
-- The rule: in a table whose key has several columns, every other column must
-- depend on the WHOLE key, not on just part of it.
--
-- What breaks it in staging.sales_1nf: the key is (org_id, order_ref, line_no).
-- order_date, customer_name, customer_email and customer_city depend only on
-- (org_id, order_ref): every line of order SO-0042 has the same date and the
-- same customer. So an order with 4 lines stores its customer 4 times, and the
-- 4 copies can disagree (they do: some lines say 'Al Madina Store', others
-- 'Al-Madina General Store').
--
-- The fix: move the columns that depend on the order alone into an orders
-- table keyed by (org_id, order_ref), and keep only the line's own facts
-- (which product, how many, at what price) in an order-lines table.
--
-- When the copies of one order disagreed, we keep line 1's values. Making that
-- choice ONCE is exactly what normalizing forces you to do.

CREATE TABLE staging.orders_2nf (
  org_id         text NOT NULL,
  order_ref      text NOT NULL,
  order_date     date NOT NULL,
  customer_name  text NOT NULL,
  customer_email text NOT NULL,
  customer_city  text NOT NULL,
  PRIMARY KEY (org_id, order_ref)
);

INSERT INTO staging.orders_2nf
SELECT org_id, order_ref, order_date, customer_name, customer_email, customer_city
FROM staging.sales_1nf
WHERE line_no = 1;

CREATE TABLE staging.order_lines_2nf (
  org_id       text          NOT NULL,
  order_ref    text          NOT NULL,
  line_no      int           NOT NULL,
  product_name text          NOT NULL,
  category     text          NOT NULL,
  unit_price   numeric(10,2) NOT NULL,
  quantity     int           NOT NULL,
  PRIMARY KEY (org_id, order_ref, line_no),
  FOREIGN KEY (org_id, order_ref) REFERENCES staging.orders_2nf (org_id, order_ref)
);

INSERT INTO staging.order_lines_2nf
SELECT org_id, order_ref, line_no, product_name, category, unit_price, quantity
FROM staging.sales_1nf;

-- Still not 3NF: customer_city depends on customer_email (not on the order),
-- and category depends on product_name (not on the line). Next migration.
