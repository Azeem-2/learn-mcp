-- Transactional outbox for MCP Events. Events commit in the same transaction as the order
-- that caused them; per-company advisory locking assigns positions in strict commit order so
-- a poll cursor can never skip an event from a slow transaction.
CREATE TABLE event_outbox (
  org_id text NOT NULL,
  event_id text NOT NULL,
  position bigint NOT NULL CHECK (position > 0),
  name text NOT NULL CHECK (name IN ('order.created', 'sales.threshold_reached')),
  data jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  sent_at timestamptz,
  PRIMARY KEY (org_id, position),
  UNIQUE (org_id, event_id)
);

CREATE INDEX ON event_outbox (org_id, name, position);
CREATE INDEX ON event_outbox (org_id, position) WHERE sent_at IS NULL;

-- Ensures sales.threshold_reached is emitted at most once per company, month and threshold value.
CREATE TABLE sales_threshold_events (
  org_id text NOT NULL,
  month text NOT NULL CHECK (month ~ '^\d{4}-(0[1-9]|1[0-2])$'),
  threshold numeric(12, 2) NOT NULL CHECK (threshold > 0),
  reached_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, month, threshold)
);

GRANT SELECT, INSERT, UPDATE ON event_outbox TO stockroom_app;
GRANT SELECT, INSERT ON sales_threshold_events TO stockroom_app;

DO $$ DECLARE business_table regclass; BEGIN
  FOREACH business_table IN ARRAY '{event_outbox, sales_threshold_events}'::regclass[] LOOP
    EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY', business_table);
    EXECUTE format($policy$CREATE POLICY tenant ON %s
      USING (org_id = current_setting('app.tenant_id', true))
      WITH CHECK (org_id = current_setting('app.tenant_id', true))$policy$, business_table);
    EXECUTE format('REVOKE TRUNCATE ON %s FROM PUBLIC, CURRENT_USER, stockroom_app', business_table);
  END LOOP;
END $$;
