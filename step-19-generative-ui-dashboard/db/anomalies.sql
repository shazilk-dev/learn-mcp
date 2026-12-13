-- The three anomalies of the flat spreadsheet, shown with queries.
-- Run these in the Neon console's SQL Editor on your step-05-try branch.
-- Predict each answer BEFORE you run it. Nothing here changes data for good:
-- the UPDATE and DELETE run inside BEGIN ... ROLLBACK.

-- 1. UPDATE ANOMALY: one customer, two cities.
--    The city is stored on every order line, so changing it means changing
--    every row, and someone missed some.
SELECT customer_email, customer_city, count(*) AS rows
FROM staging.flat_sales
WHERE org_id = 'demo' AND customer_email = 'owner@dailyneeds.example'
GROUP BY 1, 2;

--    Now "fix" it the way a person would in a spreadsheet: change one row.
--    The customer still has two cities afterwards.
BEGIN;
UPDATE staging.flat_sales SET customer_city = 'Islamabad'
WHERE row_no = (SELECT min(row_no) FROM staging.flat_sales WHERE customer_email = 'owner@dailyneeds.example');
SELECT DISTINCT customer_city FROM staging.flat_sales WHERE customer_email = 'owner@dailyneeds.example';
ROLLBACK;

-- 2. INSERT ANOMALY: you cannot add a product nobody has bought yet.
--    Every row is an order line, so a new product needs a fake order, a fake
--    customer, a date and a quantity. In 3NF it is just one row in products:
SELECT p.name, c.name AS category, p.list_price
FROM products p JOIN categories c USING (org_id, category_id)
WHERE p.org_id = 'demo' AND p.name IN ('Pure Honey 500g', 'Corn Flakes 500g', 'Floor Cleaner 1L');

-- 3. DELETE ANOMALY: delete orders and you lose facts about a PRODUCT.
--    Say the few orders with Garam Masala are cancelled and deleted. The sheet
--    then no longer knows Garam Masala exists, its category or its price.
BEGIN;
DELETE FROM staging.flat_sales WHERE org_id = 'demo' AND product_names LIKE '%Garam Masala%';
SELECT count(*) AS rows_that_still_know_garam_masala FROM staging.flat_sales WHERE product_names LIKE '%Garam Masala%';
ROLLBACK;
--    In 3NF, deleting an order removes only order rows; the product and its
--    category stay in their own tables:
SELECT p.name, c.name AS category, p.list_price
FROM products p JOIN categories c USING (org_id, category_id)
WHERE p.org_id = 'demo' AND p.name = 'Garam Masala 100g';
