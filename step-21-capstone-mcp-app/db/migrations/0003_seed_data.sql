-- Seed data for two sample companies: Northwind Distributors and Harbor Supply.
-- Operators can copy either dataset into a real company's org_id with `npm run db:copy-demo`.

-- Company 1: stockroom-northwind (specialty food and beverage distributor)
SELECT set_config('app.tenant_id', 'stockroom-northwind', true);

INSERT INTO locations (org_id, location_id, code, name) VALUES
  ('stockroom-northwind', 1, 'MAIN', 'Northwind Main Warehouse'),
  ('stockroom-northwind', 2, 'COLD', 'Northwind Cold Room');

INSERT INTO products (org_id, product_id, sku, name, category, unit, reorder_point, reorder_quantity) VALUES
  ('stockroom-northwind', 1, 'NW-TEA-01', 'Assam Loose Leaf Tea 1kg', 'Beverages', 'bag', 25, 60),
  ('stockroom-northwind', 2, 'NW-COF-02', 'Dark Roast Espresso Beans 1kg', 'Beverages', 'bag', 30, 80),
  ('stockroom-northwind', 3, 'NW-OIL-03', 'Cold-Pressed Olive Oil 5L', 'Pantry', 'tin', 15, 30),
  ('stockroom-northwind', 4, 'NW-SPC-04', 'Green Cardamom Pods 500g', 'Spices', 'pack', 20, 40),
  ('stockroom-northwind', 5, 'NW-FLR-05', 'Stoneground Wheat Flour 10kg', 'Dry Goods', 'sack', 40, 100),
  ('stockroom-northwind', 6, 'NW-HON-06', 'Wildflower Raw Honey 3kg', 'Pantry', 'jar', 18, 36);

INSERT INTO suppliers (org_id, supplier_id, name, contact_email, lead_time_days, payment_terms) VALUES
  ('stockroom-northwind', 1, 'Highland Leaf Co.', 'orders@highlandleaf.example', 5, 'Net 30'),
  ('stockroom-northwind', 2, 'Mediterranean Groves Ltd.', 'supply@medgroves.example', 7, 'Net 45'),
  ('stockroom-northwind', 3, 'Valley Mill & Grain', 'dispatch@valleymill.example', 3, 'Net 15');

INSERT INTO supplier_prices (org_id, supplier_id, product_id, unit_cost, min_order_qty, preferred) VALUES
  ('stockroom-northwind', 1, 1, 14.50, 20, true),
  ('stockroom-northwind', 1, 2, 18.00, 25, true),
  ('stockroom-northwind', 1, 4, 22.75, 10, true),
  ('stockroom-northwind', 2, 3, 38.00, 10, true),
  ('stockroom-northwind', 2, 6, 24.50, 12, true),
  ('stockroom-northwind', 2, 4, 24.00, 10, false),
  ('stockroom-northwind', 3, 5, 11.20, 40, true);

-- Initial stock movements (Assam Tea, Olive Oil, and Cardamom are below reorder point).
-- Flour (product 5) reflects opening count +25, receipt of PO #1003 (+100), and dispatch (-40) = 85 on hand.
INSERT INTO stock_movements (org_id, product_id, location_id, quantity_delta, reason, reference_type, reference_id, note, created_by, created_at) VALUES
  ('stockroom-northwind', 1, 1, 35, 'initial', NULL, NULL, 'Opening count', 'seed', now()),
  ('stockroom-northwind', 1, 1, -20, 'sale', NULL, NULL, 'Wholesale order dispatch', 'seed', now()),
  ('stockroom-northwind', 2, 1, 65, 'initial', NULL, NULL, 'Opening count', 'seed', now()),
  ('stockroom-northwind', 3, 1, 12, 'initial', NULL, NULL, 'Opening count', 'seed', now()),
  ('stockroom-northwind', 4, 2, 14, 'initial', NULL, NULL, 'Opening count', 'seed', now()),
  ('stockroom-northwind', 5, 1, 25, 'initial', NULL, NULL, 'Opening count', 'seed', now() - interval '14 days'),
  ('stockroom-northwind', 5, 1, 100, 'receipt', 'purchase_order_receipt', '1003', 'Received PO #1003', 'seed-staff', now() - interval '8 days'),
  ('stockroom-northwind', 5, 1, -40, 'sale', NULL, NULL, 'Bakery bulk dispatch', 'seed', now() - interval '3 days'),
  ('stockroom-northwind', 6, 2, 28, 'initial', NULL, NULL, 'Opening count', 'seed', now());

INSERT INTO purchase_orders (org_id, po_id, supplier_id, location_id, status, notes, submitted_by, submitted_at, approved_by, approved_at, received_by, received_at) VALUES
  ('stockroom-northwind', 1001, 1, 1, 'submitted', 'Weekly tea and cardamom replenishment', 'seed-staff', now() - interval '2 days', NULL, NULL, NULL, NULL),
  ('stockroom-northwind', 1002, 2, 1, 'approved', 'Olive oil tin restock', 'seed-staff', now() - interval '5 days', 'seed-manager', now() - interval '4 days', NULL, NULL),
  ('stockroom-northwind', 1003, 3, 1, 'received', 'Flour pallet delivery', 'seed-staff', now() - interval '12 days', 'seed-manager', now() - interval '11 days', 'seed-staff', now() - interval '8 days');

INSERT INTO purchase_order_lines (org_id, po_id, product_id, quantity, unit_cost) VALUES
  ('stockroom-northwind', 1001, 1, 60, 14.50),
  ('stockroom-northwind', 1001, 4, 40, 22.75),
  ('stockroom-northwind', 1002, 3, 30, 38.00),
  ('stockroom-northwind', 1003, 5, 100, 11.20);

INSERT INTO company_settings (org_id, currency, low_stock_buffer_percent, default_lead_time_days) VALUES
  ('stockroom-northwind', 'USD', 10, 5);

INSERT INTO company_playbooks (org_id, reorder_rules, approvers, order_window) VALUES
  (
    'stockroom-northwind',
    ARRAY['Always order at least the supplier minimum order quantity.', 'Prioritize beverages and spices before dry goods when budget is tight.'],
    ARRAY['Warehouse Manager approves orders up to 5000 USD.', 'Operations Director approves orders above 5000 USD.'],
    'Mondays and Thursdays before 15:00'
  );

-- Company 2: stockroom-harbor (hardware and packaging supplier)
SELECT set_config('app.tenant_id', 'stockroom-harbor', true);

INSERT INTO locations (org_id, location_id, code, name) VALUES
  ('stockroom-harbor', 1, 'DOCK', 'Harbor Dock Depot'),
  ('stockroom-harbor', 2, 'ANNEX', 'Harbor East Annex');

INSERT INTO products (org_id, product_id, sku, name, category, unit, reorder_point, reorder_quantity) VALUES
  ('stockroom-harbor', 1, 'HB-BOX-01', 'Corrugated Shipping Box 40x30cm', 'Packaging', 'bundle', 50, 120),
  ('stockroom-harbor', 2, 'HB-TAP-02', 'Reinforced Kraft Packing Tape 48mm', 'Packaging', 'roll', 80, 200),
  ('stockroom-harbor', 3, 'HB-WRP-03', 'Pallet Stretch Wrap 500mm', 'Packaging', 'roll', 24, 60),
  ('stockroom-harbor', 4, 'HB-BLT-04', 'Galvanized M8 Hex Bolts Box/100', 'Fasteners', 'box', 35, 75),
  ('stockroom-harbor', 5, 'HB-GLV-05', 'Cut-Resistant Work Gloves Pair', 'Safety', 'pair', 40, 90);

INSERT INTO suppliers (org_id, supplier_id, name, contact_email, lead_time_days, payment_terms) VALUES
  ('stockroom-harbor', 1, 'Coastal Board & Box', 'sales@coastalbox.example', 4, 'Net 30'),
  ('stockroom-harbor', 2, 'Anchor Fastener Works', 'orders@anchorfasteners.example', 6, 'Net 30');

INSERT INTO supplier_prices (org_id, supplier_id, product_id, unit_cost, min_order_qty, preferred) VALUES
  ('stockroom-harbor', 1, 1, 16.00, 50, true),
  ('stockroom-harbor', 1, 2, 3.25, 100, true),
  ('stockroom-harbor', 1, 3, 19.50, 20, true),
  ('stockroom-harbor', 2, 4, 12.40, 25, true),
  ('stockroom-harbor', 2, 5, 6.80, 30, true);

-- Initial stock movements (Shipping Boxes and Work Gloves are below reorder point).
INSERT INTO stock_movements (org_id, product_id, location_id, quantity_delta, reason, note, created_by) VALUES
  ('stockroom-harbor', 1, 1, 32, 'initial', 'Opening count', 'seed'),
  ('stockroom-harbor', 2, 1, 140, 'initial', 'Opening count', 'seed'),
  ('stockroom-harbor', 3, 1, 45, 'initial', 'Opening count', 'seed'),
  ('stockroom-harbor', 4, 2, 60, 'initial', 'Opening count', 'seed'),
  ('stockroom-harbor', 5, 2, 22, 'initial', 'Opening count', 'seed');

INSERT INTO purchase_orders (org_id, po_id, supplier_id, location_id, status, notes, submitted_by, submitted_at, approved_by, approved_at) VALUES
  ('stockroom-harbor', 1004, 1, 1, 'submitted', 'Urgent box replenishment', 'seed-harbor-staff', now() - interval '1 day', NULL, NULL),
  ('stockroom-harbor', 1005, 2, 2, 'approved', 'Safety gloves restock', 'seed-harbor-staff', now() - interval '3 days', 'seed-harbor-mgr', now() - interval '2 days');

INSERT INTO purchase_order_lines (org_id, po_id, product_id, quantity, unit_cost) VALUES
  ('stockroom-harbor', 1004, 1, 120, 16.00),
  ('stockroom-harbor', 1005, 5, 90, 6.80);

INSERT INTO company_settings (org_id, currency, low_stock_buffer_percent, default_lead_time_days) VALUES
  ('stockroom-harbor', 'GBP', 5, 4);

INSERT INTO company_playbooks (org_id, reorder_rules, approvers, order_window) VALUES
  (
    'stockroom-harbor',
    ARRAY['Keep at least two weeks of shipping boxes on hand.', 'Consolidate packaging orders with Coastal Board & Box to save freight.'],
    ARRAY['Depot Manager approves all standard replenishment POs.'],
    'Tuesdays before 12:00'
  );

-- Keep identity sequence past seeded PO IDs so new orders never collide.
SELECT setval(pg_get_serial_sequence('purchase_orders', 'po_id'), 2000, true);
