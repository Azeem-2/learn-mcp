-- Per-company playbook data rendered into the company-playbook skill.
CREATE TABLE company_playbooks (
  org_id text PRIMARY KEY,
  monthly_target numeric(12, 2) CHECK (monthly_target IS NULL OR monthly_target > 0),
  product_terms text[] NOT NULL DEFAULT '{}',
  sign_off_steps text[] NOT NULL DEFAULT '{}',
  updated_at timestamptz NOT NULL DEFAULT now()
);

GRANT SELECT, INSERT, UPDATE ON company_playbooks TO stockroom_app;

ALTER TABLE company_playbooks ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant ON company_playbooks
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
REVOKE TRUNCATE ON company_playbooks FROM PUBLIC, CURRENT_USER, stockroom_app;
