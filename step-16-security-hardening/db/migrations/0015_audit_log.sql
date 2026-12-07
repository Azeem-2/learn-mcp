-- Append-only audit trail of every tool call and background action (never arguments or personal data).
CREATE TABLE audit_log (
  org_id text NOT NULL,
  audit_id bigserial NOT NULL,
  actor text NOT NULL,
  tool text NOT NULL,
  result text NOT NULL CHECK (result IN ('ok', 'refused', 'error')),
  request_id text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, audit_id)
);

CREATE INDEX ON audit_log (org_id, audit_id DESC);

-- Append-only for the server's role: it may record and read audit rows, never edit or delete them.
GRANT SELECT, INSERT ON audit_log TO stockroom_app;
GRANT USAGE, SELECT ON SEQUENCE audit_log_audit_id_seq TO stockroom_app;

ALTER TABLE audit_log ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant ON audit_log
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
REVOKE TRUNCATE ON audit_log FROM PUBLIC, CURRENT_USER, stockroom_app;

-- Least-privilege role for the scheduled outbox sweep (service:events-cron).
-- Activated per transaction via SET LOCAL ROLE so it can only inspect unsent outbox rows and write its own audit rows.
DO $$ BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'stockroom_cron') THEN
    CREATE ROLE stockroom_cron NOLOGIN NOBYPASSRLS;
  END IF;
  IF (SELECT rolbypassrls OR rolsuper FROM pg_roles WHERE rolname = 'stockroom_cron') THEN
    RAISE EXCEPTION 'stockroom_cron skips row-level security. Drop it and run this again.';
  END IF;
END $$;

GRANT SELECT ON tenants, event_outbox TO stockroom_cron;
GRANT INSERT ON audit_log TO stockroom_cron;
GRANT USAGE, SELECT ON SEQUENCE audit_log_audit_id_seq TO stockroom_cron;
REVOKE TRUNCATE ON tenants, event_outbox, audit_log FROM stockroom_cron;
GRANT stockroom_cron TO stockroom_app;
