-- Oracle for step 18, rerun on STAGING before a release: answers worked out straight from the tables, read-only,
-- NOT through the server's code (no tool, no view, no helper). Run inside
-- BEGIN READ ONLY ... ROLLBACK as the branch owner. Revenue = quantity x
-- unit_price (the price actually paid), as the client counts it.
-- Company under test: Shazil Traders (staging) = org 'RqzQKkyGz15Cfnh59vJhYI16fpsrOeaz'.

-- q1
-- March 2026 revenue and orders, for EVERY company (case 1 + case 9: only one row may match the tool)
SELECT o.org_id, count(DISTINCT o.order_id) AS orders, sum(i.quantity * i.unit_price) AS revenue
FROM orders o JOIN order_items i USING (org_id, order_id)
WHERE o.order_date >= DATE '2026-03-01' AND o.order_date < DATE '2026-04-01'
GROUP BY o.org_id ORDER BY o.org_id;

-- q2
-- top 5 customers by revenue, calendar 2026
SELECT c.name, sum(i.quantity * i.unit_price) AS revenue, count(DISTINCT o.order_id) AS orders
FROM orders o JOIN order_items i USING (org_id, order_id) JOIN customers c USING (org_id, customer_id)
WHERE o.org_id = 'RqzQKkyGz15Cfnh59vJhYI16fpsrOeaz' AND o.order_date >= DATE '2026-01-01' AND o.order_date < DATE '2027-01-01'
GROUP BY c.name ORDER BY revenue DESC LIMIT 5;

-- q3
-- average order value, calendar 2026
SELECT count(*) AS orders, sum(t) AS revenue, round(sum(t) / count(*), 2) AS avg_order
FROM (SELECT o.order_id, sum(i.quantity * i.unit_price) AS t
      FROM orders o JOIN order_items i USING (org_id, order_id)
      WHERE o.org_id = 'RqzQKkyGz15Cfnh59vJhYI16fpsrOeaz' AND o.order_date >= DATE '2026-01-01' AND o.order_date < DATE '2027-01-01'
      GROUP BY o.order_id) x;

-- q4
-- order SO-0042: date, customer, lines, total
SELECT to_char(o.order_date, 'YYYY-MM-DD') AS date, c.name AS customer, i.line_no, p.name AS product, i.quantity, i.unit_price, i.quantity * i.unit_price AS line_total
FROM orders o JOIN customers c USING (org_id, customer_id) JOIN order_items i USING (org_id, order_id) JOIN products p USING (org_id, product_id)
WHERE o.org_id = 'RqzQKkyGz15Cfnh59vJhYI16fpsrOeaz' AND o.order_id = 'SO-0042' ORDER BY i.line_no;

-- q5
-- products never sold (all time)
SELECT p.name FROM products p
WHERE p.org_id = 'RqzQKkyGz15Cfnh59vJhYI16fpsrOeaz'
  AND NOT EXISTS (SELECT 1 FROM order_items i WHERE i.org_id = p.org_id AND i.product_id = p.product_id)
ORDER BY p.name;

-- q6
-- revenue by customer city, calendar 2025
SELECT c.city, sum(i.quantity * i.unit_price) AS revenue, count(DISTINCT o.order_id) AS orders
FROM orders o JOIN order_items i USING (org_id, order_id) JOIN customers c USING (org_id, customer_id)
WHERE o.org_id = 'RqzQKkyGz15Cfnh59vJhYI16fpsrOeaz' AND o.order_date >= DATE '2025-01-01' AND o.order_date < DATE '2026-01-01'
GROUP BY c.city ORDER BY revenue DESC;

-- q7
-- revenue by month, calendar 2026 (the chart's numbers)
SELECT to_char(o.order_date, 'YYYY-MM') AS month, count(DISTINCT o.order_id) AS orders, sum(i.quantity * i.unit_price) AS revenue
FROM orders o JOIN order_items i USING (org_id, order_id)
WHERE o.org_id = 'RqzQKkyGz15Cfnh59vJhYI16fpsrOeaz' AND o.order_date >= DATE '2026-01-01' AND o.order_date < DATE '2027-01-01'
GROUP BY 1 ORDER BY 1;

-- q8
-- PLANTED WRONG: March 2026 revenue at TODAY's list price instead of the price paid.
--     If the comparison is working, this must NOT match the tool.
SELECT sum(i.quantity * p.list_price) AS revenue_at_list_price
FROM orders o JOIN order_items i USING (org_id, order_id) JOIN products p USING (org_id, product_id)
WHERE o.org_id = 'RqzQKkyGz15Cfnh59vJhYI16fpsrOeaz' AND o.order_date >= DATE '2026-03-01' AND o.order_date < DATE '2026-04-01';

-- q9
-- All-time orders and revenue for EVERY company. The seed is the same in each,
-- so March can't tell them apart; the later orders each company made can.
-- The staging company has 209 orders like three seeded companies, so q10 is the isolation test here.
SELECT o.org_id, count(DISTINCT o.order_id) AS orders, sum(i.quantity * i.unit_price) AS revenue
FROM orders o JOIN order_items i USING (org_id, order_id)
GROUP BY o.org_id ORDER BY o.org_id;

-- q10
-- Order numbers that exist in ANOTHER company but not in Shazil Traders.
-- Asking the tool for one of them must give "not found", never its lines.
SELECT o.org_id, o.order_id, to_char(o.order_date, 'YYYY-MM-DD') AS date
FROM orders o
WHERE o.org_id <> 'RqzQKkyGz15Cfnh59vJhYI16fpsrOeaz'
  AND NOT EXISTS (SELECT 1 FROM orders m WHERE m.org_id = 'RqzQKkyGz15Cfnh59vJhYI16fpsrOeaz' AND m.order_id = o.order_id)
ORDER BY o.order_id;
