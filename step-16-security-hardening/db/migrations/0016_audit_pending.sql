-- A tool that only asked the user to confirm is recorded as "pending", not "ok": nothing was changed yet.
ALTER TABLE audit_log DROP CONSTRAINT audit_log_result_check;
ALTER TABLE audit_log ADD CONSTRAINT audit_log_result_check CHECK (result IN ('ok', 'pending', 'refused', 'error'));
