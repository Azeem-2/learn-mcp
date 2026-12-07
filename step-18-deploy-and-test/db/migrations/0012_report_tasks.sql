-- Adds multi-year range, size-confirmation state and cancellation to reports for MCP Tasks.
ALTER TABLE reports
  ADD COLUMN end_year integer CHECK (end_year IS NULL OR (end_year BETWEEN 1 AND 9999 AND end_year >= year AND end_year - year <= 4)),
  ADD COLUMN order_count integer CHECK (order_count IS NULL OR order_count >= 0),
  ADD COLUMN input_key text;

ALTER TABLE reports DROP CONSTRAINT reports_status_check;
ALTER TABLE reports ADD CONSTRAINT reports_status_check
  CHECK (status IN ('running', 'waiting_for_confirmation', 'waiting_for_approval', 'published', 'refused', 'failed', 'cancelled'));
