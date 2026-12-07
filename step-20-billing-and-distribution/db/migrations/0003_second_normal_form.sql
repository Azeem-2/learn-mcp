-- 2NF: every column depends on the whole key (order AND product). The date and customer depend only on
-- the order, and the category only on the product, so each moves to a table with that key.
CREATE TABLE orders (
  org_id text NOT NULL,
  order_id integer NOT NULL,
  order_date date NOT NULL,
  customer_name text NOT NULL,
  customer_email text NOT NULL,
  customer_city text NOT NULL,
  PRIMARY KEY (org_id, order_id)
);
INSERT INTO orders
SELECT DISTINCT org_id, order_no, order_date, customer_name, customer_email, customer_city FROM staging.sales_lines;

CREATE TABLE products (
  org_id text NOT NULL,
  product_id integer NOT NULL,
  name text NOT NULL,
  category text NOT NULL,
  price numeric(10, 2) NOT NULL CHECK (price >= 0),
  PRIMARY KEY (org_id, product_id),
  UNIQUE (org_id, name)
);
-- Today's price is the one on the product's latest order.
INSERT INTO products
SELECT org_id, row_number() OVER (PARTITION BY org_id ORDER BY product_name), product_name, category, unit_price
FROM (
  SELECT DISTINCT ON (org_id, product_name) * FROM staging.sales_lines
  ORDER BY org_id, product_name, order_date DESC, order_no DESC
) AS latest;

CREATE TABLE order_items (
  org_id text NOT NULL,
  order_id integer NOT NULL,
  product_id integer NOT NULL,
  quantity integer NOT NULL CHECK (quantity > 0),
  -- A copy on purpose: the price at the time of sale must not change when products.price does.
  unit_price numeric(10, 2) NOT NULL CHECK (unit_price >= 0),
  PRIMARY KEY (org_id, order_id, product_id),
  -- org_id is in every foreign key, so no row can point at another company's row.
  FOREIGN KEY (org_id, order_id) REFERENCES orders ON DELETE CASCADE,
  FOREIGN KEY (org_id, product_id) REFERENCES products
);
INSERT INTO order_items
SELECT line.org_id, line.order_no, products.product_id, line.quantity, line.unit_price
FROM staging.sales_lines AS line
JOIN products ON products.org_id = line.org_id AND products.name = line.product_name;

DROP TABLE staging.sales_lines;
