-- 0014: which draft an order came from (step 11).
--
-- submit_draft writes the draft's id on the order. If the answer is lost on the
-- way back and the user submits again, the server finds this order by that id
-- instead of creating a second one. The unique index is the database's own
-- guarantee: one draft can become at most ONE order per company.
--
-- Orders made with create_order (and the imported ones) have no draft: NULL.
-- The index skips them, so they don't count against each other.
--
-- Row-level security and the grants on `orders` already cover a new column.
ALTER TABLE orders ADD COLUMN draft_id text;
COMMENT ON COLUMN orders.draft_id IS 'Draft order this was submitted from (submit_draft); NULL otherwise.';

CREATE UNIQUE INDEX orders_one_per_draft ON orders (org_id, draft_id) WHERE draft_id IS NOT NULL;
