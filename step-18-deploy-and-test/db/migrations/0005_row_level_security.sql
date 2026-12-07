-- The server signs in as this role. It owns nothing, can't change the schema and can't skip row-level
-- security. It is created here because a role made in the Neon console gets BYPASSRLS.
-- Set its password by hand, so it never reaches Git (see NOTES.md).
DO $$ BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'stockroom_app') THEN
    CREATE ROLE stockroom_app LOGIN NOBYPASSRLS;
  END IF;
  IF (SELECT rolbypassrls OR rolsuper FROM pg_roles WHERE rolname = 'stockroom_app') THEN
    RAISE EXCEPTION 'stockroom_app skips row-level security. Drop it and run this again.';
  END IF;
END $$;
-- One company's slow or stuck work must not hold the connections the others need.
ALTER ROLE stockroom_app SET statement_timeout = '10s';
ALTER ROLE stockroom_app SET lock_timeout = '5s';
ALTER ROLE stockroom_app SET idle_in_transaction_session_timeout = '15s';

GRANT USAGE ON SCHEMA staging TO stockroom_app;
GRANT SELECT ON staging.flat_sales, customers, categories, products, orders, order_items TO stockroom_app;
GRANT INSERT ON orders, order_items TO stockroom_app;

-- Every business table shows and accepts only the rows of the company set for this transaction. With no
-- company set, nothing matches. FORCE applies the policy to the tables' owner too, unless it has BYPASSRLS
-- as Neon's does.
DO $$ DECLARE business_table regclass; BEGIN
  FOREACH business_table IN ARRAY '{staging.flat_sales, customers, categories, products, orders, order_items}'::regclass[] LOOP
    EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY', business_table);
    EXECUTE format($policy$CREATE POLICY tenant ON %s
      USING (org_id = current_setting('app.tenant_id', true))
      WITH CHECK (org_id = current_setting('app.tenant_id', true))$policy$, business_table);
    -- Row-level security doesn't apply to TRUNCATE.
    EXECUTE format('REVOKE TRUNCATE ON %s FROM PUBLIC, CURRENT_USER, stockroom_app', business_table);
  END LOOP;
END $$;
