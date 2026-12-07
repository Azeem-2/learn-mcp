-- The server signs in as stockroom_app. It owns nothing, cannot alter the schema, and cannot bypass RLS.
DO $$ BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'stockroom_app') THEN
    CREATE ROLE stockroom_app LOGIN NOBYPASSRLS;
  END IF;
  IF (SELECT rolbypassrls OR rolsuper FROM pg_roles WHERE rolname = 'stockroom_app') THEN
    RAISE EXCEPTION 'stockroom_app skips row-level security. Drop it and run this again.';
  END IF;
END $$;

-- Keep one company's slow query from holding pooled connections other companies need.
ALTER ROLE stockroom_app SET statement_timeout = '10s';
ALTER ROLE stockroom_app SET lock_timeout = '5s';
ALTER ROLE stockroom_app SET idle_in_transaction_session_timeout = '15s';

-- Least-privilege table and sequence grants.
-- Catalog tables allow managers to create/update rows (never DELETE); stock_movements and audit_log are append-only.
GRANT SELECT, INSERT, UPDATE ON locations, products, suppliers, supplier_prices TO stockroom_app;
GRANT SELECT, INSERT ON stock_movements, purchase_order_lines, audit_log TO stockroom_app;
GRANT SELECT, INSERT, UPDATE ON purchase_orders, company_settings, company_playbooks TO stockroom_app;
GRANT USAGE, SELECT ON SEQUENCE stock_movements_movement_id_seq, purchase_orders_po_id_seq, audit_log_audit_id_seq TO stockroom_app;

-- Every business table enforces tenant isolation via app.tenant_id set per transaction.
DO $$ DECLARE business_table regclass; BEGIN
  FOREACH business_table IN ARRAY '{
    locations,
    products,
    suppliers,
    supplier_prices,
    stock_movements,
    purchase_orders,
    purchase_order_lines,
    company_settings,
    company_playbooks,
    audit_log
  }'::regclass[] LOOP
    EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY', business_table);
    EXECUTE format($policy$CREATE POLICY tenant ON %s
      USING (org_id = current_setting('app.tenant_id', true))
      WITH CHECK (org_id = current_setting('app.tenant_id', true))$policy$, business_table);
    -- Row-level security does not apply to TRUNCATE.
    EXECUTE format('REVOKE TRUNCATE ON %s FROM PUBLIC, CURRENT_USER, stockroom_app', business_table);
  END LOOP;
END $$;
