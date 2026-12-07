-- Billing plans, per-company subscriptions, server-recorded Checkout sessions,
-- webhook idempotency log, and one narrow lookup function for unauthenticated Stripe webhooks.

CREATE TABLE plans (
  plan_id text PRIMARY KEY CHECK (plan_id IN ('free', 'team', 'business')),
  name text NOT NULL,
  monthly_price_cents integer NOT NULL CHECK (monthly_price_cents >= 0),
  monthly_tool_calls integer NOT NULL CHECK (monthly_tool_calls > 0),
  sort_order integer NOT NULL UNIQUE
);

INSERT INTO plans (plan_id, name, monthly_price_cents, monthly_tool_calls, sort_order) VALUES
  ('free',     'Free',     0,    500,   1),
  ('team',     'Team',     2900, 5000,  2),
  ('business', 'Business', 9900, 25000, 3);

-- Control-plane tables live in the shared database (like tenants). A company without a row is on Free.
CREATE TABLE company_plans (
  org_id text PRIMARY KEY,
  plan_id text NOT NULL REFERENCES plans (plan_id),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'trialing', 'past_due', 'canceled')),
  stripe_customer_id text UNIQUE,
  stripe_subscription_id text UNIQUE,
  current_period_end timestamptz,
  last_event_created bigint NOT NULL DEFAULT 0 CHECK (last_event_created >= 0),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE checkout_sessions (
  org_id text NOT NULL,
  session_id text NOT NULL,
  plan_id text NOT NULL REFERENCES plans (plan_id),
  created_by text NOT NULL,
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'completed', 'expired')),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, session_id),
  UNIQUE (session_id)
);

-- Append-only webhook event log so each Stripe event ID is applied at most once.
CREATE TABLE stripe_events (
  org_id text NOT NULL,
  event_id text NOT NULL,
  event_type text NOT NULL,
  event_created bigint NOT NULL,
  processed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, event_id),
  UNIQUE (event_id)
);

GRANT SELECT ON plans TO stockroom_app;
GRANT SELECT, INSERT, UPDATE ON company_plans, checkout_sessions TO stockroom_app;
GRANT SELECT, INSERT ON stripe_events TO stockroom_app;

ALTER TABLE plans ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY plans_read ON plans FOR SELECT USING (true);
REVOKE TRUNCATE ON plans FROM PUBLIC, CURRENT_USER, stockroom_app;

DO $$ DECLARE
  business_table regclass;
  table_owner text := current_user;
BEGIN
  FOREACH business_table IN ARRAY '{company_plans, checkout_sessions, stripe_events}'::regclass[] LOOP
    EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY', business_table);
    EXECUTE format($policy$CREATE POLICY tenant ON %s
      USING (org_id = current_setting('app.tenant_id', true))
      WITH CHECK (org_id = current_setting('app.tenant_id', true))$policy$, business_table);
    EXECUTE format('REVOKE TRUNCATE ON %s FROM PUBLIC, CURRENT_USER, stockroom_app', business_table);
  END LOOP;

  -- Narrow read-only policy used only inside lookup_billing_company (SECURITY DEFINER owned by table_owner),
  -- so webhook lookups work under FORCE ROW LEVEL SECURITY even when the owner role has NOBYPASSRLS.
  FOREACH business_table IN ARRAY '{company_plans, checkout_sessions}'::regclass[] LOOP
    EXECUTE format($policy$CREATE POLICY billing_lookup ON %s FOR SELECT
      USING (current_user = %L AND current_setting('app.billing_lookup', true) = 'on')$policy$, business_table, table_owner);
  END LOOP;
END $$;

-- Unauthenticated Stripe webhooks have no signed-in user, so forced RLS hides checkout_sessions and company_plans.
-- This narrow function returns only the company ID for a recorded Checkout session, subscription, or customer ID.
CREATE FUNCTION public.lookup_billing_company(
  p_session_id text DEFAULT NULL,
  p_subscription_id text DEFAULT NULL,
  p_customer_id text DEFAULT NULL
) RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_org_id text;
BEGIN
  PERFORM set_config('app.billing_lookup', 'on', true);

  IF p_session_id IS NOT NULL THEN
    SELECT org_id INTO v_org_id
    FROM public.checkout_sessions
    WHERE session_id = p_session_id
    LIMIT 1;
    IF v_org_id IS NOT NULL THEN
      RETURN v_org_id;
    END IF;
  END IF;

  IF p_subscription_id IS NOT NULL THEN
    SELECT org_id INTO v_org_id
    FROM public.company_plans
    WHERE stripe_subscription_id = p_subscription_id
    LIMIT 1;
    IF v_org_id IS NOT NULL THEN
      RETURN v_org_id;
    END IF;
  END IF;

  IF p_customer_id IS NOT NULL THEN
    SELECT org_id INTO v_org_id
    FROM public.company_plans
    WHERE stripe_customer_id = p_customer_id
    LIMIT 1;
    IF v_org_id IS NOT NULL THEN
      RETURN v_org_id;
    END IF;
  END IF;

  RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION public.lookup_billing_company(text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.lookup_billing_company(text, text, text) TO stockroom_app;
