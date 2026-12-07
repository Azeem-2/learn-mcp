// Copies the demo company's data into yours: npm run db:copy-demo -- <your company ID>
import { withDatabase } from "../src/database.ts";

// Parents come before the tables that point at them.
const tables = {
  "staging.flat_sales": "row_no, order_no, order_date, customer_name, customer_email, customer_city, product_name, category, quantity, unit_price",
  customers: "customer_id, name, email, city",
  categories: "category_id, name",
  products: "product_id, name, price, category_id",
  orders: "order_id, order_date, customer_id",
  order_items: "order_id, product_id, quantity, unit_price",
};

export async function copyDemo(connectionString: string, orgId: string) {
  await withDatabase(connectionString, async (query) => {
    await query("BEGIN");
    for (const [table, columns] of Object.entries(tables)) {
      await query(`INSERT INTO ${table} (org_id, ${columns}) SELECT $1, ${columns} FROM ${table} WHERE org_id = 'demo'`, [orgId]);
    }
    await query("COMMIT");
  });
}

if (process.argv[1]?.endsWith("copy-demo.ts")) {
  const orgId = process.argv[2];
  if (!process.env.DATABASE_URL || !orgId) throw new Error("Set DATABASE_URL in .dev.vars and pass your company ID.");
  await copyDemo(process.env.DATABASE_URL, orgId);
  console.log(`Copied the demo data into ${orgId}.`);
}
