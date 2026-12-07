-- Lets a retried or simultaneous draft submission return the existing order instead of creating a second one.
ALTER TABLE orders ADD COLUMN request_id text;
CREATE UNIQUE INDEX orders_org_request_id_idx ON orders (org_id, request_id) WHERE request_id IS NOT NULL;
