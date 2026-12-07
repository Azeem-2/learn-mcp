-- Marks an order cancelled without deleting its history. Totals and summaries leave cancelled orders out.
ALTER TABLE orders ADD COLUMN cancelled_at timestamptz;
-- Least privilege: the server's role may only mark an order cancelled, never edit its customer or date.
GRANT UPDATE (cancelled_at) ON orders TO stockroom_app;
