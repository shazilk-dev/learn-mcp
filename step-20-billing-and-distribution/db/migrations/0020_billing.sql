-- 0020: plans and billing (step 20). Who has paid for what, so the server can
-- decide on EVERY tool call whether the company's plan allows it.
--
-- Billing is Stockroom's own record of its customers, not the customer's
-- business data, so it lives in the SHARED database for every company, also the
-- enterprise ones. That gives Stripe's webhook one place to look.

-- The three plans. A small catalogue, the same for everyone.
CREATE TABLE plans (
  plan                text    PRIMARY KEY CHECK (plan IN ('free', 'pro', 'team')),
  title               text    NOT NULL,
  price_cents         integer NOT NULL CHECK (price_cents >= 0),
  -- Monthly limits, counted per company.
  monthly_calls       integer NOT NULL CHECK (monthly_calls >= 0),
  monthly_reports     integer NOT NULL CHECK (monthly_reports >= 0),
  monthly_import_rows integer NOT NULL CHECK (monthly_import_rows >= 0),
  -- How the server finds the price in Stripe, so no price id is copied into
  -- the code. NULL for the free plan.
  stripe_lookup_key   text    UNIQUE
);
COMMENT ON TABLE plans IS 'The plans a company can be on (step 20), with their monthly limits.';

-- Inserted before row-level security is switched on, because FORCE applies to
-- the owner too and there is deliberately no write policy.
INSERT INTO plans (plan, title, price_cents, monthly_calls, monthly_reports, monthly_import_rows, stripe_lookup_key) VALUES
  ('free', 'Free',    0,    30,  0,     0, NULL),
  ('pro',  'Pro',  2900,  2000, 10,  2000, 'stockroom_pro_monthly'),
  ('team', 'Team', 9900, 10000, 50, 20000, 'stockroom_team_monthly');

ALTER TABLE plans ENABLE ROW LEVEL SECURITY;
ALTER TABLE plans FORCE  ROW LEVEL SECURITY;
-- Everyone may read the price list; nobody using the app may change it.
CREATE POLICY plans_read ON plans FOR SELECT TO app_connector USING (true);
GRANT SELECT ON plans TO app_connector;

-- What each company is on NOW. No row means the free plan.
CREATE TABLE company_billing (
  org_id                 text        PRIMARY KEY CHECK (org_id <> '' AND length(org_id) <= 64),
  plan                   text        NOT NULL DEFAULT 'free' REFERENCES plans (plan),
  -- Stripe's own subscription status ('active', 'canceled' ...), or 'none'.
  status                 text        NOT NULL DEFAULT 'none' CHECK (status ~ '^[a-z_]{2,40}$'),
  stripe_customer_id     text        CHECK (length(stripe_customer_id) <= 255),
  stripe_subscription_id text        UNIQUE CHECK (length(stripe_subscription_id) <= 255),
  -- Stripe's `created` time of the newest event applied; an older one is ignored.
  last_event_created     bigint      NOT NULL DEFAULT 0,
  updated_at             timestamptz NOT NULL DEFAULT now()
);
COMMENT ON TABLE company_billing IS 'Each company''s plan and its Stripe subscription (step 20). Only the Stripe webhook changes the plan.';

-- Every Checkout session the server created, and for which company. This is how
-- the webhook knows the company: never from metadata or anything Stripe echoes
-- back from a client.
CREATE TABLE checkout_sessions (
  org_id     text        NOT NULL CHECK (org_id <> ''),
  session_id text        NOT NULL UNIQUE CHECK (session_id ~ '^cs_[A-Za-z0-9_]{5,250}$'),
  plan       text        NOT NULL REFERENCES plans (plan),
  -- The owner or admin who started it.
  created_by text        NOT NULL CHECK (created_by <> ''),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, session_id)
);
COMMENT ON TABLE checkout_sessions IS 'Checkout sessions the server created (step 20): the only record of which company a payment belongs to.';

-- Stripe may send the same event twice; its id is stored so it counts once.
CREATE TABLE stripe_events (
  org_id     text        NOT NULL CHECK (org_id <> ''),
  event_id   text        NOT NULL UNIQUE CHECK (length(event_id) BETWEEN 5 AND 255),
  type       text        NOT NULL CHECK (length(type) <= 80),
  created    bigint      NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, event_id)
);
COMMENT ON TABLE stripe_events IS 'Stripe events already handled (step 20), so a repeat does nothing.';

ALTER TABLE company_billing   ENABLE ROW LEVEL SECURITY;
ALTER TABLE company_billing   FORCE  ROW LEVEL SECURITY;
ALTER TABLE checkout_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE checkout_sessions FORCE  ROW LEVEL SECURITY;
ALTER TABLE stripe_events     ENABLE ROW LEVEL SECURITY;
ALTER TABLE stripe_events     FORCE  ROW LEVEL SECURITY;

CREATE POLICY company_billing_one_company ON company_billing FOR ALL TO app_connector
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
CREATE POLICY checkout_sessions_one_company ON checkout_sessions FOR ALL TO app_connector
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
CREATE POLICY stripe_events_one_company ON stripe_events FOR ALL TO app_connector
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- THE NARROW LOOKUP. A webhook has no signed-in user, so no company is set and
-- the policies above show nothing. These two let it READ the one row whose exact
-- Stripe id it already holds (from an event whose signature was verified), and
-- nothing else: src/db.ts then asks only for org_id. They never allow a write.
CREATE POLICY checkout_sessions_by_stripe_id ON checkout_sessions FOR SELECT TO app_connector
  USING (session_id = current_setting('app.stripe_ref', true));
CREATE POLICY company_billing_by_stripe_id ON company_billing FOR SELECT TO app_connector
  USING (stripe_subscription_id = current_setting('app.stripe_ref', true));

GRANT SELECT, INSERT, UPDATE ON company_billing TO app_connector;
GRANT SELECT, INSERT ON checkout_sessions, stripe_events TO app_connector;
REVOKE TRUNCATE ON plans, company_billing, checkout_sessions, stripe_events FROM PUBLIC, CURRENT_USER;
