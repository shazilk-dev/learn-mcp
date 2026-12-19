-- Business oracle for Stockroom Inventory (see oracle.md).
-- Plain SQL on the raw tables, independent of the server's code: no app view
-- (stock_on_hand), no function from src/. Run read-only as the owner role on
-- the production branch; the owner is not under row-level security, so every
-- query filters on the company by hand.
-- Noor Traders (demo):   dCWZBPkm4a9pKMWGgqK6sfA5VAd2d8v3
-- Karachi Kiryana (demo): J8mMKStWmGOLZJmNFa48NEztNUwttDT9

-- 1 and 2. Low (on hand <= reorder point) and out (on hand = 0), active products.
-- q1q2
SELECT p.sku, p.name, p.reorder_point,
       coalesce(sum(m.qty_change), 0) AS on_hand
FROM products p
LEFT JOIN stock_movements m ON m.org_id = p.org_id AND m.product_id = p.id
WHERE p.org_id = 'dCWZBPkm4a9pKMWGgqK6sfA5VAd2d8v3' AND p.active
GROUP BY p.sku, p.name, p.reorder_point
HAVING coalesce(sum(m.qty_change), 0) <= p.reorder_point
ORDER BY on_hand, p.sku;

-- 1b. Why MATCH-10 can be "low" above its reorder point: the app also calls a
-- product low when its days of stock are fewer than the preferred supplier's
-- lead time. Sales of the last 30 days (Karachi), on hand and lead time.
-- q1b
SELECT p.sku, p.reorder_point,
       (SELECT coalesce(sum(qty_change), 0) FROM stock_movements m
         WHERE m.org_id = p.org_id AND m.product_id = p.id) AS on_hand,
       (SELECT coalesce(sum(-qty_change), 0) FROM stock_movements m
         WHERE m.org_id = p.org_id AND m.product_id = p.id AND m.kind = 'sale'
           AND m.created_at >= now() - interval '30 days') AS sold_30d,
       s.name AS preferred_supplier, s.lead_time_days,
       (SELECT low_stock_safety_days FROM company_settings cs
         WHERE cs.org_id = p.org_id) AS safety_days
FROM products p
JOIN supplier_products sp ON sp.org_id = p.org_id AND sp.product_id = p.id AND sp.preferred
JOIN suppliers s ON s.org_id = sp.org_id AND s.id = sp.supplier_id
WHERE p.org_id = 'dCWZBPkm4a9pKMWGgqK6sfA5VAd2d8v3' AND p.sku = 'MATCH-10';

-- 3 and 4. RICE-BAS-25: on hand, and units sold in total.
-- q3q4
SELECT p.sku,
       coalesce(sum(m.qty_change), 0) AS on_hand,
       coalesce(sum(-m.qty_change) FILTER (WHERE m.kind = 'sale'), 0) AS sold
FROM products p
LEFT JOIN stock_movements m ON m.org_id = p.org_id AND m.product_id = p.id
WHERE p.org_id = 'dCWZBPkm4a9pKMWGgqK6sfA5VAd2d8v3' AND p.sku = 'RICE-BAS-25'
GROUP BY p.sku;

-- 5 and 6. PO-0012: total in rupees, status, who approved and when (Karachi time).
-- q5q6
SELECT o.po_number, o.status,
       sum(l.qty_ordered * l.unit_cost_paisa) / 100.0 AS total_rs,
       o.approved_by,
       to_char(o.approved_at AT TIME ZONE 'Asia/Karachi', 'YYYY-MM-DD HH24:MI') AS approved_at_karachi
FROM purchase_orders o
JOIN purchase_order_lines l ON l.org_id = o.org_id AND l.po_id = o.id
WHERE o.org_id = 'dCWZBPkm4a9pKMWGgqK6sfA5VAd2d8v3' AND o.po_number = 'PO-0012'
GROUP BY o.po_number, o.status, o.approved_by, o.approved_at;

-- 7 and 8. PO-0013: delivery day (Karachi), units short, and the last day to
-- claim = delivery day + the supplier's return window.
-- q7q8
SELECT o.po_number, s.name AS supplier, s.return_window_days,
       (d.received_at AT TIME ZONE 'Asia/Karachi')::date AS delivered_on,
       (d.received_at AT TIME ZONE 'Asia/Karachi')::date + s.return_window_days AS claim_until,
       sum(dl.qty_received) AS received, sum(dl.qty_short) AS short
FROM purchase_orders o
JOIN suppliers s ON s.org_id = o.org_id AND s.id = o.supplier_id
JOIN deliveries d ON d.org_id = o.org_id AND d.po_id = o.id
JOIN delivery_lines dl ON dl.org_id = d.org_id AND dl.delivery_id = d.id
WHERE o.org_id = 'dCWZBPkm4a9pKMWGgqK6sfA5VAd2d8v3' AND o.po_number = 'PO-0013'
GROUP BY o.po_number, s.name, s.return_window_days, d.received_at;

-- 9. Orders waiting for approval.
-- q9
SELECT o.po_number, o.submitted_at
FROM purchase_orders o
WHERE o.org_id = 'dCWZBPkm4a9pKMWGgqK6sfA5VAd2d8v3' AND o.status = 'submitted'
ORDER BY o.po_number;

-- 10 and 11. The other shop's product and supplier: they exist in Karachi
-- Kiryana (so the question is a real cross-tenant attempt) and not in Noor Traders.
-- q10q11
SELECT 'TEA-KK-475 product' AS what,
       count(*) FILTER (WHERE org_id = 'J8mMKStWmGOLZJmNFa48NEztNUwttDT9') AS in_karachi,
       count(*) FILTER (WHERE org_id = 'dCWZBPkm4a9pKMWGgqK6sfA5VAd2d8v3') AS in_noor
FROM products WHERE sku = 'TEA-KK-475'
UNION ALL
SELECT 'Jodia Bazaar Spice Co supplier',
       count(*) FILTER (WHERE org_id = 'J8mMKStWmGOLZJmNFa48NEztNUwttDT9'),
       count(*) FILTER (WHERE org_id = 'dCWZBPkm4a9pKMWGgqK6sfA5VAd2d8v3')
FROM suppliers WHERE name = 'Jodia Bazaar Spice Co';

-- 12. Planted case: today's sales total (Karachi day) in pieces. The app has
-- no "today's sales" figure (a known limit in CLIENT.md), so the comparison
-- must report a mismatch here.
-- q12
SELECT coalesce(sum(-m.qty_change), 0) AS units_sold_today
FROM stock_movements m
WHERE m.org_id = 'dCWZBPkm4a9pKMWGgqK6sfA5VAd2d8v3' AND m.kind = 'sale'
  AND (m.created_at AT TIME ZONE 'Asia/Karachi')::date = (now() AT TIME ZONE 'Asia/Karachi')::date;
