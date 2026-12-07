import { env } from "cloudflare:workers";
import { createMcpHandler } from "agents/mcp/server";
import { beforeAll, describe, expect, it } from "vitest";
import { copyDemo } from "../scripts/copy-demo";
import { forTenant, withDatabase } from "../src/database";
import { createServer } from "../src/server";
import { callTool, mcpRequest, rpc } from "./mcp-http";
import type { ToolResult } from "./mcp-http";
import { connect } from "./oauth";
import type { Person } from "./oauth";
import { sql, sqlAs, urls } from "./sql";

let ada: Person;
let ben: Person; // Same data as Ada's company, but every customer and product is marked BETA.
let tables: string[];

beforeAll(async () => {
  [ada, ben] = [await connect("Ada"), await connect("Ben")];
  await copyDemo(urls.owner, ada.orgId);
  await copyDemo(urls.owner, ben.orgId);
  await sql("UPDATE customers SET name = 'BETA ' || name WHERE org_id = $1", [ben.orgId]);
  await sql("UPDATE products SET name = 'BETA ' || name WHERE org_id = $1", [ben.orgId]);
  // Read from the catalog, so a new business table is tested without being listed here.
  tables = (await sql("SELECT attrelid::regclass::text AS name FROM pg_attribute JOIN pg_class ON pg_class.oid = attrelid WHERE attname = 'org_id' AND relkind = 'r' ORDER BY name")).map(({ name }) => name);
});

describe("the database", () => {
  it("gives the server's role no way around row-level security", async () => {
    expect(await sql("SELECT rolsuper, rolbypassrls, rolcreaterole, rolcreatedb FROM pg_roles WHERE rolname = 'stockroom_app'"))
      .toEqual([{ rolsuper: false, rolbypassrls: false, rolcreaterole: false, rolcreatedb: false }]);
    const inSchemas = "relnamespace IN ('public'::regnamespace, 'staging'::regnamespace)";
    const risks = await sql(`SELECT 'table without forced policy' AS risk, oid::regclass::text AS name FROM pg_class
        WHERE relkind = 'r' AND ${inSchemas} AND has_table_privilege('stockroom_app', oid, 'SELECT') AND NOT (relrowsecurity AND relforcerowsecurity)
      UNION ALL SELECT 'owned by the server', oid::regclass::text FROM pg_class WHERE pg_get_userbyid(relowner) = 'stockroom_app'
      UNION ALL SELECT 'TRUNCATE allowed', oid::regclass::text FROM pg_class
        WHERE relkind = 'r' AND ${inSchemas} AND relrowsecurity AND (has_table_privilege('stockroom_app', oid, 'TRUNCATE') OR has_table_privilege('owner', oid, 'TRUNCATE'))
      UNION ALL SELECT 'view that skips policies', oid::regclass::text FROM pg_class
        WHERE ${inSchemas} AND has_table_privilege('stockroom_app', oid, 'SELECT') AND (relkind = 'm' OR relkind = 'v' AND NOT coalesce(reloptions @> '{security_invoker=true}', false))
      UNION ALL SELECT 'function with its owner''s rights', oid::regprocedure::text FROM pg_proc
        WHERE prosecdef AND pronamespace <> 'pg_catalog'::regnamespace AND has_function_privilege('stockroom_app', oid, 'EXECUTE')`);
    expect(risks).toEqual([]);
    await expect(sqlAs(urls.app, ada.orgId, "CREATE TABLE mine (id integer)")).rejects.toThrow("permission denied");
    await expect(sqlAs(urls.app, ada.orgId, "SELECT * FROM schema_migrations")).rejects.toThrow("permission denied");
  });

  it("shows and accepts only the set company's rows, in every business table", async () => {
    expect(tables).toEqual(expect.arrayContaining(["customers", "orders", "order_items", "products", "categories", "staging.flat_sales"]));
    for (const table of tables) {
      const rows = await sqlAs(urls.writer, ada.orgId, `SELECT DISTINCT org_id FROM ${table}`);
      expect(rows, table).toEqual([{ org_id: ada.orgId }]);
      expect(await withDatabase(urls.writer, (query) => query(`SELECT * FROM ${table}`)), table).toEqual([]);
      // Writing into, or moving a row to, the other company.
      const refused = "row-level security";
      await expect(sqlAs(urls.writer, ada.orgId, `INSERT INTO ${table} SELECT (json_populate_record(t, json_build_object('org_id', $1::text))).* FROM ${table} AS t LIMIT 1`, [ben.orgId]), table).rejects.toThrow(refused);
      await expect(sqlAs(urls.writer, ada.orgId, `UPDATE ${table} SET org_id = $1`, [ben.orgId]), table).rejects.toThrow(refused);
      expect(await sqlAs(urls.writer, ada.orgId, `DELETE FROM ${table} WHERE org_id = $1 RETURNING 1`, [ben.orgId]), table).toEqual([]);
    }
  });

  it("forgets the company when the transaction ends, even on a reused connection", async () => {
    // The test database keeps a user's session settings, as a connection pool does.
    const orders = "SELECT count(*)::integer AS count FROM orders";
    const [during] = await forTenant(urls.app, ada, (query) => query<{ count: number }>(orders));
    const [after] = await withDatabase(urls.app, (query) => query<{ count: number }>(orders));
    expect([during.count > 0, after.count]).toEqual([true, 0]);
  });

  it("copies only the demo company's rows, even for an operator whose role skips the policies", async () => {
    await copyDemo(urls.bypass, "copied");
    const count = "SELECT count(*)::integer AS n FROM customers WHERE org_id = $1";
    expect(await sql(count, ["copied"])).toEqual(await sql(count, ["demo"]));
  });
});

// Every tool must be listed here, so a new one can't skip these checks.
const calls: Record<string, object[]> = {
  describe_schema: [{}],
  get_sales_summary: [{ groupBy: "month" }, { groupBy: "product" }, { groupBy: "customer", from: "2026-03-01", to: "2026-08-31" }],
  answer_business_question: ["monthly_revenue", "top_products", "best_customers", "revenue_by_category", "revenue_by_city", "average_order_value", "largest_orders", "slowest_products", "quiet_customers", "price_changes"].map((question) => ({ question })),
  compare_designs: [{ question: "monthly_revenue" }, { question: "revenue_by_category" }, { question: "revenue_by_city" }],
  list_orders: [{}, { customer: "harbor", product: "oil", limit: 25 }, { cursor: "2026-06-01:1120" }],
  get_order: [{ orderId: 1001 }],
  list_catalog: [{}, { search: "tea" }],
  create_order: [{ customerId: 1, items: [{ productId: 1, quantity: 2 }, { productId: 3, quantity: 1 }] }],
  list_company_members: [{}],
};

describe("the tools", () => {
  // The same tool for the same person, but through a database role that ignores row-level security.
  async function withoutPolicies(person: Person, name: string, args: object): Promise<ToolResult> {
    const server = () => createServer({ AUTH_DB: env.AUTH_DB, HYPERDRIVE: { connectionString: urls.bypass } }, { ...person, role: "admin" });
    const response = await createMcpHandler(server, { route: "/mcp" }).fetch(mcpRequest(person, "tools/call", { name, arguments: args }));
    return (await response.json<{ result: ToolResult }>()).result;
  }

  it("covers every tool", async () => {
    const { tools } = (await rpc(ada, "tools/list")).result;
    expect(Object.keys(calls).sort()).toEqual(tools.map(({ name }: { name: string }) => name).sort());
  });

  it.each(Object.keys(calls))("%s returns only the caller's company, with or without the policies", async (name) => {
    for (const args of calls[name]) {
      const [mine, theirs] = [await callTool(ada, name, args), await callTool(ben, name, args)];
      expect(mine.isError, JSON.stringify(mine.content)).not.toBe(true);
      expect(JSON.stringify(mine)).not.toContain("BETA");
      if (!["describe_schema", "list_company_members", "answer_business_question", "get_sales_summary", "compare_designs"].includes(name)) expect(JSON.stringify(theirs)).toContain("BETA");
      // Each query must also filter by company itself, in case a policy is ever missing.
      const unprotected = (await withoutPolicies(ada, name, args)).structuredContent;
      if (name === "create_order") unprotected.order.orderId -= 1;
      expect(unprotected).toEqual(mine.structuredContent);
    }
  });
});
