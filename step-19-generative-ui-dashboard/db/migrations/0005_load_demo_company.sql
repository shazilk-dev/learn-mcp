-- 0005: move the demo company's data from the 2NF staging tables into the 3NF
-- tables. Each fact is decided ONCE here, with a rule you can defend:
--
--   * A customer is identified by their email (lower-case, no spaces).
--     Name: the spelling used most often.  City: the one on their LATEST order,
--     because a city that changes over time usually means the shop moved.
--   * A product is identified by its name with spaces and case ignored, so
--     'Cooking oil 5 L' and 'Cooking Oil 5L' are the same product.
--     Name and category: the ones used most often.
--     list_price: the price on its latest sale (today's catalog price).
--   * order_items keeps the price each line was really sold at (the copy on purpose).

-- Product choices, computed once and reused below. Dropped at the end of the migration.
CREATE TEMP TABLE product_choice ON COMMIT DROP AS
SELECT
  l.org_id,
  lower(regexp_replace(l.product_name, '\s', '', 'g')) AS product_key,
  mode() WITHIN GROUP (ORDER BY l.product_name)        AS name,
  mode() WITHIN GROUP (ORDER BY l.category)            AS category,
  (array_agg(l.unit_price ORDER BY o.order_date DESC, l.order_ref DESC, l.line_no DESC))[1] AS list_price
FROM staging.order_lines_2nf AS l
JOIN staging.orders_2nf      AS o USING (org_id, order_ref)
GROUP BY l.org_id, lower(regexp_replace(l.product_name, '\s', '', 'g'));

-- 1. Categories: one row per category name a product actually uses.
INSERT INTO categories (org_id, name)
SELECT DISTINCT org_id, category FROM product_choice
ORDER BY org_id, category;

-- 2. Products, each pointing at its category in the SAME company.
INSERT INTO products (org_id, category_id, name, list_price)
SELECT pc.org_id, c.category_id, pc.name, pc.list_price
FROM product_choice AS pc
JOIN categories     AS c ON c.org_id = pc.org_id AND c.name = pc.category
ORDER BY pc.org_id, pc.name;

-- 3. Customers.
INSERT INTO customers (org_id, name, email, city)
SELECT
  o.org_id,
  mode() WITHIN GROUP (ORDER BY btrim(o.customer_name)),
  lower(btrim(o.customer_email)),
  (array_agg(btrim(o.customer_city) ORDER BY o.order_date DESC, o.order_ref DESC))[1]
FROM staging.orders_2nf AS o
GROUP BY o.org_id, lower(btrim(o.customer_email))
ORDER BY o.org_id, 2;

-- 4. Orders, each pointing at its customer.
INSERT INTO orders (org_id, order_id, customer_id, order_date)
SELECT o.org_id, o.order_ref, c.customer_id, o.order_date
FROM staging.orders_2nf AS o
JOIN customers AS c ON c.org_id = o.org_id AND c.email = lower(btrim(o.customer_email));

-- 5. Order lines, each pointing at its order and its product.
INSERT INTO order_items (org_id, order_id, line_no, product_id, quantity, unit_price)
SELECT l.org_id, l.order_ref, l.line_no, p.product_id, l.quantity, l.unit_price
FROM staging.order_lines_2nf AS l
JOIN product_choice AS pc ON pc.org_id = l.org_id AND pc.product_key = lower(regexp_replace(l.product_name, '\s', '', 'g'))
JOIN products       AS p  ON p.org_id = pc.org_id AND p.name = pc.name;

-- 6. What the spreadsheet could never hold (the INSERT anomaly): products in the
--    catalog that nobody has bought yet, and a whole new category. In the flat
--    sheet a product only exists if it is on an order line.
INSERT INTO categories (org_id, name) VALUES ('demo', 'Breakfast');
INSERT INTO products (org_id, category_id, name, list_price)
SELECT 'demo', c.category_id, v.name, v.price
FROM (VALUES
  ('Pure Honey 500g',  'Breakfast', 950.00),
  ('Corn Flakes 500g', 'Breakfast', 780.00),
  ('Floor Cleaner 1L', 'Household', 390.00)
) AS v(name, category, price)
JOIN categories AS c ON c.org_id = 'demo' AND c.name = v.category;
