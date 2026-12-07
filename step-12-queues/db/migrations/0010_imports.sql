-- Tracks each bulk order import and the outcome of every row so retries are idempotent
-- and the model can check progress and failure reasons.
CREATE TABLE imports (
  org_id text NOT NULL,
  import_id uuid NOT NULL,
  user_id text NOT NULL,
  total_rows integer NOT NULL CHECK (total_rows > 0),
  status text NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'finished', 'refused', 'failed')),
  reason text,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, import_id)
);

CREATE TABLE import_rows (
  org_id text NOT NULL,
  import_id uuid NOT NULL,
  row_number integer NOT NULL CHECK (row_number > 0),
  status text NOT NULL CHECK (status IN ('done', 'failed')),
  order_id integer,
  reason text,
  PRIMARY KEY (org_id, import_id, row_number),
  FOREIGN KEY (org_id, import_id) REFERENCES imports ON DELETE CASCADE,
  FOREIGN KEY (org_id, order_id) REFERENCES orders,
  CHECK ((status = 'done') = (order_id IS NOT NULL))
);

CREATE INDEX ON import_rows (org_id, order_id) WHERE order_id IS NOT NULL;

GRANT SELECT, INSERT, UPDATE ON imports TO stockroom_app;
GRANT SELECT, INSERT ON import_rows TO stockroom_app;

DO $$ DECLARE business_table regclass; BEGIN
  FOREACH business_table IN ARRAY '{imports, import_rows}'::regclass[] LOOP
    EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY', business_table);
    EXECUTE format($policy$CREATE POLICY tenant ON %s
      USING (org_id = current_setting('app.tenant_id', true))
      WITH CHECK (org_id = current_setting('app.tenant_id', true))$policy$, business_table);
    EXECUTE format('REVOKE TRUNCATE ON %s FROM PUBLIC, CURRENT_USER, stockroom_app', business_table);
  END LOOP;
END $$;
