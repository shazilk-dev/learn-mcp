-- 0002: FIRST NORMAL FORM (1NF)
--
-- The rule: every cell holds ONE value, and there are no repeating groups.
--
-- What breaks it in staging.flat_sales: a few rows put two products in one row,
-- so product_names, categories, unit_prices and quantities hold lists such as
-- 'Sella Rice 5kg, Chakki Atta 10kg' and '1650, 1300'. You cannot add up a cell
-- that says '1650, 1300', and you cannot search it reliably.
--
-- The fix: split every list into its own row (one row per product on the
-- order), give each line a number within its order, and store each value with
-- its real type (date, number, whole number). The key of this table is
-- (org_id, order_ref, line_no): one company, one order, one line.
--
-- Note what is NOT fixed yet: the customer's details and the product's details
-- are still repeated on every line. That is the job of 2NF and 3NF.

CREATE TABLE staging.sales_1nf (
  org_id         text          NOT NULL,
  order_ref      text          NOT NULL,
  line_no        int           NOT NULL,
  order_date     date          NOT NULL,
  customer_name  text          NOT NULL,
  customer_email text          NOT NULL,
  customer_city  text          NOT NULL,
  product_name   text          NOT NULL,
  category       text          NOT NULL,
  unit_price     numeric(10,2) NOT NULL,
  quantity       int           NOT NULL,
  PRIMARY KEY (org_id, order_ref, line_no)
);

INSERT INTO staging.sales_1nf
SELECT
  f.org_id,
  f.order_ref,
  -- Lines are numbered in spreadsheet order within each order: 1, 2, 3...
  row_number() OVER (PARTITION BY f.org_id, f.order_ref ORDER BY f.row_no, part.n)::int,
  f.order_date::date,
  f.customer_name,
  f.customer_email,
  f.customer_city,
  btrim(part.product),
  btrim(part.category),
  btrim(part.price)::numeric(10,2),
  btrim(part.qty)::int
FROM staging.flat_sales AS f
-- unnest() with several arrays walks them side by side: the 1st product goes
-- with the 1st price and the 1st quantity, the 2nd with the 2nd, and so on.
CROSS JOIN LATERAL unnest(
  string_to_array(f.product_names, ','),
  string_to_array(f.categories, ','),
  string_to_array(f.unit_prices, ','),
  string_to_array(f.quantities, ',')
) WITH ORDINALITY AS part(product, category, price, qty, n);
