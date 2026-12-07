-- Which database holds each company's data. A company without a row is on the shared tier.
-- Only the shared database's copy of this table is read.
CREATE TABLE tenants (
  org_id text PRIMARY KEY,
  tier text NOT NULL CHECK (tier IN ('shared', 'enterprise')),
  -- The name of a Hyperdrive binding in wrangler.jsonc.
  database text NOT NULL CHECK (database ~ '^HYPERDRIVE(_[A-Z0-9]+)*$'),
  CHECK ((tier = 'shared') = (database = 'HYPERDRIVE'))
);

CREATE TABLE company_settings (
  org_id text PRIMARY KEY,
  currency text NOT NULL DEFAULT 'USD' CHECK (currency ~ '^[A-Z]{3}$'),
  fiscal_year_start_month integer NOT NULL DEFAULT 1 CHECK (fiscal_year_start_month BETWEEN 1 AND 12),
  sales_threshold numeric(12, 2) NOT NULL DEFAULT 10000 CHECK (sales_threshold > 0)
);

GRANT SELECT ON tenants, company_settings TO stockroom_app;
GRANT INSERT, UPDATE ON company_settings TO stockroom_app;

DO $$ DECLARE business_table regclass; BEGIN
  FOREACH business_table IN ARRAY '{tenants, company_settings}'::regclass[] LOOP
    EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY', business_table);
    EXECUTE format($policy$CREATE POLICY tenant ON %s
      USING (org_id = current_setting('app.tenant_id', true))
      WITH CHECK (org_id = current_setting('app.tenant_id', true))$policy$, business_table);
    EXECUTE format('REVOKE TRUNCATE ON %s FROM PUBLIC, CURRENT_USER, stockroom_app', business_table);
  END LOOP;
END $$;
