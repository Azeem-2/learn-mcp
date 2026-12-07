-- The old spreadsheet, exactly as a distributor might keep it: one row per order line, with the
-- customer's and product's details typed again on every row. All people and companies are fictional.
CREATE SCHEMA staging;

CREATE TABLE staging.flat_sales (
  org_id text NOT NULL,
  row_no integer NOT NULL,
  order_no integer NOT NULL,
  order_date date NOT NULL,
  customer_name text NOT NULL,
  customer_email text NOT NULL,
  customer_city text NOT NULL,
  -- Text, because some cells hold several values, such as 'Basmati rice 5 kg; Sunflower oil 1 L'.
  product_name text NOT NULL,
  category text NOT NULL,
  quantity text NOT NULL,
  unit_price text NOT NULL,
  PRIMARY KEY (org_id, row_no)
);

-- A year of orders for the demo company, December 2025 to November 2026. The arithmetic spreads
-- customers, products and quantities over the year and gives the same rows in every database.
WITH customer (n, name, email, city) AS (VALUES
  (0, 'Bayview Mart', 'orders@bayview.example', 'Karachi'),
  (1, 'Cedar Grocers', 'buying@cedar.example', 'Lahore'),
  (2, 'Harbor Foods', 'office@harbor.example', 'Karachi'),
  (3, 'Juniper Cafe', 'hello@juniper.example', 'Islamabad'),
  (4, 'Maple Corner Store', 'shop@maple.example', 'Faisalabad'),
  (5, 'Northgate Wholesale', 'purchasing@northgate.example', 'Lahore'),
  (6, 'Orchard Kitchen', 'chef@orchard.example', 'Multan')
), product (n, name, category, price) AS (VALUES
  (0, 'Basmati rice 5 kg', 'Rice and flour', 14.50),
  (1, 'Wheat flour 10 kg', 'Rice and flour', 9.80),
  (2, 'Sunflower oil 1 L', 'Oils', 3.20),
  (3, 'Olive oil 500 ml', 'Oils', 7.40),
  (4, 'Red lentils 1 kg', 'Pulses', 2.60),
  (5, 'Chickpeas 1 kg', 'Pulses', 2.90),
  (6, 'Black tea 250 g', 'Drinks', 4.10),
  (7, 'Mango juice 1 L', 'Drinks', 2.20),
  (8, 'Sea salt 800 g', 'Seasoning', 1.10),
  (9, 'Chilli powder 200 g', 'Seasoning', 2.75)
), sale AS (
  SELECT order_no, line, DATE '2025-12-01' + (order_no - 1001) * 365 / 240 AS order_date,
    (order_no * 5 + order_no / 9) % 7 AS customer_n, (order_no * 7 + order_no / 11 + line * 3) % 10 AS product_n
  FROM generate_series(1001, 1240) AS order_no, generate_series(0, 2) AS line
  WHERE line <= order_no % 3
)
INSERT INTO staging.flat_sales
SELECT 'demo', row_number() OVER (ORDER BY order_no, line), order_no, order_date, customer.name, customer.email,
  -- Harbor Foods moved in July, but only some of its rows were corrected.
  CASE WHEN customer.n = 2 AND order_date >= '2026-07-01' AND order_no % 2 = 0 THEN 'Hyderabad' ELSE customer.city END,
  product.name, product.category,
  (2 + (order_no * 5 + line * 7) % 11 + extract(month FROM order_date)::integer / 4)::text,
  -- Oils cost 10% more from June, so old orders must keep their old price.
  (CASE WHEN product.category = 'Oils' AND order_date >= '2026-06-01' THEN round(product.price * 1.1, 2) ELSE product.price END)::text
FROM sale
JOIN customer ON customer.n = customer_n
JOIN product ON product.n = product_n;

-- Rows typed in a hurry: several products in one cell, and a product that was only ever sold once.
INSERT INTO staging.flat_sales VALUES
  ('demo', 9001, 1241, '2026-11-28', 'Harbor Foods', 'office@harbor.example', 'Hyderabad', 'Basmati rice 5 kg; Sunflower oil 1 L', 'Rice and flour; Oils', '6; 12', '14.50; 3.52'),
  ('demo', 9002, 1242, '2026-11-29', 'Juniper Cafe', 'hello@juniper.example', 'Islamabad', 'Black tea 250 g; Mango juice 1 L; Sea salt 800 g', 'Drinks; Drinks; Seasoning', '10; 24; 5', '4.10; 2.20; 1.10'),
  ('demo', 9003, 1243, '2026-11-30', 'Orchard Kitchen', 'chef@orchard.example', 'Multan', 'Saffron 1 g', 'Seasoning', '3', '6.90');
