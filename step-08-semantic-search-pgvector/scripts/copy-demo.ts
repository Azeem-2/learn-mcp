// Copies the demo company's data into yours: npm run db:copy-demo -- <your company ID>
// For an enterprise company, add the variable that holds its database: DATABASE_URL_ENTERPRISE
import { forTenant } from "../src/database.ts";

// Parents come before the tables that point at them.
const tables = {
  "staging.flat_sales": "row_no, order_no, order_date, customer_name, customer_email, customer_city, product_name, category, quantity, unit_price",
  customers: "customer_id, name, email, city",
  categories: "category_id, name",
  products: "product_id, name, price, category_id, description",
  orders: "order_id, order_date, customer_id",
  order_items: "order_id, product_id, quantity, unit_price",
};

// Neon's owner role skips row-level security, so the query names the company it reads.
export async function copyDemo(connectionString: string, orgId: string) {
  const copies = await forTenant(connectionString, { orgId: "demo" }, async (query) => {
    const read = [];
    for (const [table, columns] of Object.entries(tables)) {
      const [{ rows }] = await query<{ rows: unknown }>(`SELECT json_agg(t) AS rows FROM ${table} AS t WHERE org_id = 'demo'`);
      read.push({ table, columns, rows: JSON.stringify(rows) });
    }
    return read;
  });
  await forTenant(connectionString, { orgId }, async (query) => {
    for (const { table, columns, rows } of copies) {
      await query(`INSERT INTO ${table} (org_id, ${columns}) SELECT $1, ${columns} FROM json_populate_recordset(NULL::${table}, $2)`, [orgId, rows]);
    }
  });
}

if (process.argv[1]?.endsWith("copy-demo.ts")) {
  const [orgId, database = "DATABASE_URL"] = process.argv.slice(2);
  const url = process.env[database];
  if (!url || !orgId) throw new Error("Set DATABASE_URL in .env and pass your company ID.");
  await copyDemo(url, orgId);
  console.log(`Copied the demo data into ${orgId}.`);
}
