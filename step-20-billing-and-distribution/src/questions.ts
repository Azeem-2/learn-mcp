// Every query is written here and reviewed. $1 is always the signed-in user's company.
// Cancelled orders are left out of all totals and summaries.
export const lines = `FROM order_items AS item
  JOIN orders USING (org_id, order_id)
  JOIN customers USING (org_id, customer_id)
  JOIN products USING (org_id, product_id)
  JOIN categories USING (org_id, category_id)
  WHERE org_id = $1 AND orders.cancelled_at IS NULL`;
export const revenue = "round(sum(item.quantity * item.unit_price), 2)::float8 AS revenue";

export const questions = {
  monthly_revenue: `SELECT to_char(order_date, 'YYYY-MM') AS month, ${revenue} ${lines} GROUP BY month ORDER BY month`,
  top_products: `SELECT products.name AS product, sum(item.quantity)::float8 AS units, ${revenue} ${lines} GROUP BY products.name ORDER BY revenue DESC, product LIMIT 10`,
  best_customers: `SELECT customers.name AS customer, count(DISTINCT order_id)::integer AS orders, ${revenue} ${lines} GROUP BY customer_id, customers.name ORDER BY revenue DESC, customer LIMIT 10`,
  revenue_by_category: `SELECT categories.name AS category, ${revenue} ${lines} GROUP BY categories.name ORDER BY revenue DESC, category`,
  revenue_by_city: `SELECT customers.city, ${revenue} ${lines} GROUP BY customers.city ORDER BY revenue DESC, city`,
  average_order_value: `SELECT to_char(order_date, 'YYYY-MM') AS month, count(DISTINCT order_id)::integer AS orders,
    round(sum(item.quantity * item.unit_price) / count(DISTINCT order_id), 2)::float8 AS average_order ${lines} GROUP BY month ORDER BY month`,
  largest_orders: `SELECT order_id, order_date::text, customers.name AS customer, ${revenue} ${lines} GROUP BY order_id, order_date, customers.name ORDER BY revenue DESC, order_id LIMIT 10`,
  slowest_products: `SELECT products.name AS product, coalesce(sum(item.quantity), 0)::float8 AS units, max(orders.order_date)::text AS last_sold
    FROM products
    LEFT JOIN (order_items AS item JOIN orders USING (org_id, order_id))
      ON item.org_id = products.org_id AND item.product_id = products.product_id AND orders.cancelled_at IS NULL
    WHERE products.org_id = $1 GROUP BY products.product_id, products.name ORDER BY units, product LIMIT 10`,
  quiet_customers: `SELECT customers.name AS customer, max(orders.order_date)::text AS last_order
    FROM customers LEFT JOIN orders
      ON orders.org_id = customers.org_id AND orders.customer_id = customers.customer_id AND orders.cancelled_at IS NULL
    WHERE customers.org_id = $1 GROUP BY customers.customer_id, customers.name ORDER BY max(orders.order_date) NULLS FIRST, customer LIMIT 10`,
  price_changes: `SELECT products.name AS product, min(item.unit_price)::float8 AS lowest_price, max(item.unit_price)::float8 AS highest_price,
    products.price::float8 AS price_today ${lines} GROUP BY product_id, products.name, products.price
    HAVING min(item.unit_price) <> max(item.unit_price) ORDER BY product`,
} satisfies Record<string, string>;
export type Question = keyof typeof questions;

// The same questions asked of the spreadsheet. A cell that holds several values can't be calculated
// with, so those rows are left out, which is one reason why the two answers differ.
const sheet = "FROM staging.flat_sales WHERE org_id = $1 AND quantity NOT LIKE '%;%'";
const sheetRevenue = "round(sum(quantity::integer * unit_price::numeric), 2)::float8 AS revenue";
export const spreadsheetQuestions = {
  monthly_revenue: `SELECT to_char(order_date, 'YYYY-MM') AS month, ${sheetRevenue} ${sheet} GROUP BY month ORDER BY month`,
  revenue_by_category: `SELECT category, ${sheetRevenue} ${sheet} GROUP BY category ORDER BY revenue DESC, category`,
  revenue_by_city: `SELECT customer_city AS city, ${sheetRevenue} ${sheet} GROUP BY city ORDER BY revenue DESC, city`,
} satisfies Partial<Record<Question, string>>;
export type ComparableQuestion = keyof typeof spreadsheetQuestions;

export const anomalies = {
  severalValuesInOneCell: `SELECT order_no, product_name AS cell FROM staging.flat_sales
    WHERE org_id = $1 AND product_name LIKE '%;%' ORDER BY order_no LIMIT 10`,
  customersWithSeveralCities: `SELECT customer_name AS customer, string_agg(DISTINCT customer_city, ', ') AS cities
    FROM staging.flat_sales WHERE org_id = $1 GROUP BY customer_email, customer_name HAVING count(DISTINCT customer_city) > 1 ORDER BY customer LIMIT 10`,
  productsLostWithOneOrder: `SELECT product_name AS product, min(order_no) AS only_order FROM staging.flat_sales
    WHERE org_id = $1 AND product_name NOT LIKE '%;%' GROUP BY product_name HAVING count(DISTINCT order_no) = 1 ORDER BY product LIMIT 10`,
};

// Read from Postgres's own catalog, so it always matches the real tables.
export const schemaQuery = `SELECT namespace.nspname || '.' || class.relname AS name,
  (SELECT json_agg(json_build_object('name', attname, 'type', format_type(atttypid, atttypmod), 'required', attnotnull) ORDER BY attnum)
    FROM pg_attribute WHERE attrelid = class.oid AND attnum > 0 AND NOT attisdropped) AS columns,
  (SELECT json_agg(pg_get_constraintdef(oid) ORDER BY contype DESC, conname)
    FROM pg_constraint WHERE conrelid = class.oid AND contype IN ('p', 'f', 'u', 'c')) AS keys
  FROM pg_class AS class JOIN pg_namespace AS namespace ON namespace.oid = class.relnamespace
  WHERE class.relkind = 'r' AND class.relname = ANY ($1) AND namespace.nspname IN ('public', 'staging') ORDER BY name`;
export const tables = ["flat_sales", "customers", "categories", "products", "orders", "order_items"];
