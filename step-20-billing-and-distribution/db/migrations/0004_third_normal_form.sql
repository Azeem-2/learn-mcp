-- 3NF: no column depends on another non-key column. In orders, the name and city depend on the email
-- (the customer), not on the order. In products, the category is a fact with its own table.
CREATE TABLE customers (
  org_id text NOT NULL,
  customer_id integer NOT NULL,
  name text NOT NULL,
  email text NOT NULL,
  city text NOT NULL,
  PRIMARY KEY (org_id, customer_id),
  UNIQUE (org_id, email)
);
-- Where the spreadsheet disagrees with itself, the latest order wins. Each fact is now stored once.
INSERT INTO customers
SELECT org_id, row_number() OVER (PARTITION BY org_id ORDER BY customer_name), customer_name, customer_email, customer_city
FROM (
  SELECT DISTINCT ON (org_id, customer_email) * FROM orders
  ORDER BY org_id, customer_email, order_date DESC, order_id DESC
) AS latest;

CREATE TABLE categories (
  org_id text NOT NULL,
  category_id integer NOT NULL,
  name text NOT NULL,
  PRIMARY KEY (org_id, category_id),
  UNIQUE (org_id, name)
);
INSERT INTO categories
SELECT org_id, row_number() OVER (PARTITION BY org_id ORDER BY category), category
FROM (SELECT DISTINCT org_id, category FROM products) AS distinct_category;

ALTER TABLE orders ADD COLUMN customer_id integer;
UPDATE orders SET customer_id = customers.customer_id FROM customers
WHERE customers.org_id = orders.org_id AND customers.email = orders.customer_email;
ALTER TABLE orders
  ALTER COLUMN customer_id SET NOT NULL,
  ADD FOREIGN KEY (org_id, customer_id) REFERENCES customers,
  DROP COLUMN customer_name,
  DROP COLUMN customer_email,
  DROP COLUMN customer_city;

ALTER TABLE products ADD COLUMN category_id integer;
UPDATE products SET category_id = categories.category_id FROM categories
WHERE categories.org_id = products.org_id AND categories.name = products.category;
ALTER TABLE products
  ALTER COLUMN category_id SET NOT NULL,
  ADD FOREIGN KEY (org_id, category_id) REFERENCES categories,
  DROP COLUMN category;

-- Postgres doesn't index foreign keys by itself.
CREATE INDEX ON orders (org_id, customer_id);
CREATE INDEX ON orders (org_id, order_date);
CREATE INDEX ON order_items (org_id, product_id);
CREATE INDEX ON products (org_id, category_id);
