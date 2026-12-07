-- 1NF: each cell holds one value. product_name, category, quantity and unit_price break it when they
-- hold lists. Every list becomes one row per product, and (company, order, product) identifies a row.
CREATE TABLE staging.sales_lines (
  org_id text NOT NULL,
  order_no integer NOT NULL,
  order_date date NOT NULL,
  customer_name text NOT NULL,
  customer_email text NOT NULL,
  customer_city text NOT NULL,
  product_name text NOT NULL,
  category text NOT NULL,
  quantity integer NOT NULL,
  unit_price numeric(10, 2) NOT NULL,
  PRIMARY KEY (org_id, order_no, product_name)
);

INSERT INTO staging.sales_lines
SELECT org_id, order_no, order_date, customer_name, customer_email, customer_city,
  item.product_name, item.category, item.quantity::integer, item.unit_price::numeric
FROM staging.flat_sales AS flat, ROWS FROM (
  string_to_table(flat.product_name, '; '), string_to_table(flat.category, '; '),
  string_to_table(flat.quantity, '; '), string_to_table(flat.unit_price, '; ')
) AS item (product_name, category, quantity, unit_price);
