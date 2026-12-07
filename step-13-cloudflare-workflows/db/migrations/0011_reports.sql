-- Tracks each year-end sales report Workflow run, its saved summary and its approval outcome.
CREATE TABLE reports (
  org_id text NOT NULL,
  report_id uuid NOT NULL,
  user_id text NOT NULL,
  year integer NOT NULL CHECK (year BETWEEN 1 AND 9999),
  status text NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'waiting_for_approval', 'published', 'refused', 'failed')),
  current_step text NOT NULL DEFAULT 'starting',
  result jsonb,
  reason text,
  approved_by text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, report_id)
);

GRANT SELECT, INSERT, UPDATE ON reports TO stockroom_app;

ALTER TABLE reports ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant ON reports
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
REVOKE TRUNCATE ON reports FROM PUBLIC, CURRENT_USER, stockroom_app;
