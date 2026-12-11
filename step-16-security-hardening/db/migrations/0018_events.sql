-- 0018: business events (step 15), kept in a TRANSACTIONAL OUTBOX.
--
-- create_order (and submit_draft, which uses it) writes its events into
-- event_outbox INSIDE the order's own transaction. So:
--   * a rolled-back order leaves no event behind (nothing to announce),
--   * a committed order always has its event (nothing can be lost between the
--     commit and "send it"), and
--   * the outbox is also the history that events/poll and list_recent_events
--     read, and that a webhook subscription resumes from after a failure.
--
-- Delivery happens AFTER the commit, from a queue (src/event-delivery.ts), so a
-- slow webhook never makes create_order wait.

-- The company's event counter. Taking the next number LOCKS this company's row
-- until COMMIT, so a company's events are committed in the order of their
-- numbers. A poller that has seen event 7 can then never miss an event 6 that
-- commits a moment later (the classic outbox "gap" bug of a global sequence).
CREATE TABLE event_counters (
  org_id    text   PRIMARY KEY CHECK (org_id <> ''),
  last_seq  bigint NOT NULL CHECK (last_seq > 0)
);
COMMENT ON TABLE event_counters IS 'Per-company event number (step 15). Locked per company while an event is written, so events commit in order.';

CREATE TABLE event_outbox (
  org_id      text        NOT NULL CHECK (org_id <> ''),
  -- The company's own event number: what a cursor points at.
  seq         bigint      NOT NULL CHECK (seq > 0),
  -- The id a client uses to ignore a copy it has already seen.
  event_id    uuid        NOT NULL DEFAULT gen_random_uuid(),
  name        text        NOT NULL CHECK (name IN ('order.created', 'sales.threshold_reached')),
  -- Small on purpose: ids, totals and a short name, never full records or
  -- personal data. The CHECK keeps any future bug from stuffing a record in.
  data        jsonb       NOT NULL CHECK (jsonb_typeof(data) = 'object' AND octet_length(data::text) <= 2048),
  -- Set for an event that may happen only ONCE, e.g. 'threshold:2026-12:500000'
  -- (a month's threshold). The unique key below makes a second one impossible.
  once_key    text        CHECK (once_key IS NULL OR once_key <> ''),
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, seq),
  UNIQUE (org_id, event_id),
  UNIQUE (org_id, once_key)
);
COMMENT ON TABLE event_outbox IS 'Business events (step 15), written in the same transaction as the change that caused them.';

-- events/poll and webhook delivery read "this company's events of this name after number N".
CREATE INDEX event_outbox_by_name ON event_outbox (org_id, name, seq);

ALTER TABLE event_counters ENABLE ROW LEVEL SECURITY;
ALTER TABLE event_counters FORCE  ROW LEVEL SECURITY;
CREATE POLICY event_counters_one_company ON event_counters FOR ALL TO app_connector
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE event_outbox ENABLE ROW LEVEL SECURITY;
ALTER TABLE event_outbox FORCE  ROW LEVEL SECURITY;
CREATE POLICY event_outbox_one_company ON event_outbox FOR ALL TO app_connector
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- Least privilege: the Worker adds events and reads them. It never changes or
-- deletes one (an event that happened stays happened).
GRANT SELECT, INSERT, UPDATE ON event_counters TO app_connector;
GRANT SELECT, INSERT ON event_outbox TO app_connector;
REVOKE TRUNCATE ON event_counters, event_outbox FROM PUBLIC, CURRENT_USER;
