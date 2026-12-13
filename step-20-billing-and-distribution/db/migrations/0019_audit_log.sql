-- 0019: the audit log (step 16). One row per tool call: WHO did WHAT, WHEN,
-- and how it ENDED. It answers a client's security team asking "who removed
-- this person?" or "did anyone outside the company touch our data?".
--
-- What it never holds: tool arguments, results, tokens, secrets, emails,
-- customer names or any other personal data. Only ids and short codes. A CHECK
-- on every text column keeps a future bug from stuffing a record in.
--
-- Like every business table: org_id first, row-level security FORCED, and the
-- Worker's role may only add and read rows. Nobody using the app can change or
-- delete history (UPDATE and DELETE are not granted), which is the point of an
-- audit log.

CREATE TABLE audit_log (
  org_id      text        NOT NULL CHECK (org_id <> '' AND length(org_id) <= 64),
  id          bigint      GENERATED ALWAYS AS IDENTITY,
  at          timestamptz NOT NULL DEFAULT now(),
  -- 'user' = a signed-in person through a tool call. 'service' = background
  -- work with no person behind it (a dead-letter queue, a delivery run).
  actor_kind  text        NOT NULL CHECK (actor_kind IN ('user', 'service')),
  -- A Better Auth user id, or a named service identity like 'service:import-dlq'.
  actor       text        NOT NULL CHECK (actor <> '' AND length(actor) <= 64),
  -- The tool (or background action) that ran.
  action      text        NOT NULL CHECK (action ~ '^[a-z][a-z0-9_.:-]{1,63}$'),
  -- A short outcome code from a fixed vocabulary (see src/audit.ts), never free text.
  outcome     text        NOT NULL CHECK (outcome ~ '^[a-z][a-z0-9_]{1,39}$'),
  request_id  text        NOT NULL CHECK (length(request_id) BETWEEN 1 AND 64),
  ms          integer     NOT NULL CHECK (ms >= 0),
  PRIMARY KEY (org_id, id)
);
COMMENT ON TABLE audit_log IS 'Who called which tool, when, with what outcome (step 16). Ids and codes only: no arguments, results or personal data.';

-- "What happened in this company lately?" and "what did this person do?"
CREATE INDEX audit_log_by_time  ON audit_log (org_id, at DESC);
CREATE INDEX audit_log_by_actor ON audit_log (org_id, actor, at DESC);

ALTER TABLE audit_log ENABLE ROW LEVEL SECURITY;
ALTER TABLE audit_log FORCE  ROW LEVEL SECURITY;
CREATE POLICY audit_log_one_company ON audit_log FOR ALL TO app_connector
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- Append-only for the app: add and read, never change or delete.
-- (Row-level security does not stop TRUNCATE, so nobody gets it: see 0006.)
GRANT SELECT, INSERT ON audit_log TO app_connector;
REVOKE TRUNCATE ON audit_log FROM PUBLIC, CURRENT_USER;
