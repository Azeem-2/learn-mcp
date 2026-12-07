import { createMcpHandler } from "agents/mcp/server";
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { copyDemo } from "../../scripts/copy-demo";
import { forTenant, withDatabase } from "../../src/database";
import { createServer } from "../../src/server";
import { userStateFor } from "../../src/user-state";
import { callConfirmedTool, callTool, confirmWith, mcpRequest, rpc } from "../mcp-http";
import type { ToolResult } from "../mcp-http";
import { connect } from "../oauth";
import type { Person } from "../oauth";
import { envWith, sql, sqlAs, urls } from "../sql";

let ada: Person; // Seeded from Northwind (marked ALPHA).
let ben: Person; // Seeded from Harbor (marked BETA).
let tables: string[];

async function resetRateLimit(...people: Person[]) {
  for (const person of people) {
    await runInDurableObject(userStateFor(env, person), (_, state) => {
      const hasTable = [...state.storage.sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'write_calls'")].length > 0;
      if (hasTable) state.storage.sql.exec("DELETE FROM write_calls");
    });
  }
}

beforeAll(async () => {
  [ada, ben] = [await connect("Ada"), await connect("Ben")];
  await copyDemo(urls.owner, ada.orgId, "stockroom-northwind");
  await copyDemo(urls.owner, ben.orgId, "stockroom-harbor");
  for (const [person, mark] of [[ada, "ALPHA"], [ben, "BETA"]] as const) {
    for (const table of ["locations", "products", "suppliers"]) {
      await sql(`UPDATE ${table} SET name = $2 || ' ' || name WHERE org_id = $1`, [person.orgId, mark]);
    }
    await sql("UPDATE company_playbooks SET reorder_rules = ARRAY[$2 || ' rule'] WHERE org_id = $1", [person.orgId, mark]);
  }
  await sql("UPDATE company_settings SET currency = 'PKR' WHERE org_id = $1", [ada.orgId]);
  await sql("UPDATE company_settings SET currency = 'SEK' WHERE org_id = $1", [ben.orgId]);
  // Ensure at least one audit row exists for each company before inspecting all tables.
  await callTool(ada, "get_company_settings");
  await callTool(ben, "get_company_settings");

  // Discover every business table with org_id from the catalog so a new table can never skip RLS checks.
  tables = (await sql("SELECT attrelid::regclass::text AS name FROM pg_attribute JOIN pg_class ON pg_class.oid = attrelid WHERE attname = 'org_id' AND relkind = 'r' ORDER BY name")).map(({ name }) => name);
});

describe("the database", () => {
  it("gives the server's role no way around row-level security", async () => {
    expect(await sql("SELECT rolsuper, rolbypassrls, rolcreaterole, rolcreatedb FROM pg_roles WHERE rolname = 'stockroom_app'"))
      .toEqual([{ rolsuper: false, rolbypassrls: false, rolcreaterole: false, rolcreatedb: false }]);
    const risks = await sql(`SELECT 'table without forced policy' AS risk, oid::regclass::text AS name FROM pg_class
        WHERE relkind = 'r' AND relnamespace = 'public'::regnamespace AND has_table_privilege('stockroom_app', oid, 'SELECT') AND NOT (relrowsecurity AND relforcerowsecurity)
      UNION ALL SELECT 'owned by the server', oid::regclass::text FROM pg_class WHERE pg_get_userbyid(relowner) = 'stockroom_app'
      UNION ALL SELECT 'TRUNCATE allowed', oid::regclass::text FROM pg_class
        WHERE relkind = 'r' AND relnamespace = 'public'::regnamespace AND relrowsecurity AND (has_table_privilege('stockroom_app', oid, 'TRUNCATE') OR has_table_privilege('owner', oid, 'TRUNCATE'))
      UNION ALL SELECT 'view that skips policies', oid::regclass::text FROM pg_class
        WHERE relnamespace = 'public'::regnamespace AND has_table_privilege('stockroom_app', oid, 'SELECT') AND (relkind = 'm' OR relkind = 'v' AND NOT coalesce(reloptions @> '{security_invoker=true}', false))
      UNION ALL SELECT 'function with its owner''s rights', oid::regprocedure::text FROM pg_proc
        WHERE prosecdef AND pronamespace <> 'pg_catalog'::regnamespace AND has_function_privilege('stockroom_app', oid, 'EXECUTE')`);
    expect(risks).toEqual([]);
    await expect(sqlAs(urls.app, ada.orgId, "CREATE TABLE mine (id integer)")).rejects.toThrow("permission denied");
    await expect(sqlAs(urls.app, ada.orgId, "SELECT * FROM schema_migrations")).rejects.toThrow("permission denied");
  });

  it("shows and accepts only the set company's rows, in every business table", async () => {
    expect(tables).toEqual(expect.arrayContaining([
      "locations", "products", "suppliers", "supplier_prices", "stock_movements",
      "purchase_orders", "purchase_order_lines", "company_settings", "company_playbooks", "audit_log",
    ]));
    for (const table of tables) {
      const rows = await sqlAs(urls.writer, ada.orgId, `SELECT DISTINCT org_id FROM ${table}`);
      expect(rows, table).toEqual([{ org_id: ada.orgId }]);
      expect(await withDatabase(urls.writer, (query) => query(`SELECT * FROM ${table}`)), table).toEqual([]);
      const refused = "row-level security";
      await expect(sqlAs(urls.writer, ada.orgId, `INSERT INTO ${table} SELECT (json_populate_record(t, json_build_object('org_id', $1::text))).* FROM ${table} AS t LIMIT 1`, [ben.orgId]), table).rejects.toThrow(refused);
      await expect(sqlAs(urls.writer, ada.orgId, `UPDATE ${table} SET org_id = $1`, [ben.orgId]), table).rejects.toThrow(refused);
      expect(await sqlAs(urls.writer, ada.orgId, `DELETE FROM ${table} WHERE org_id = $1 RETURNING 1`, [ben.orgId]), table).toEqual([]);
    }
  });

  it("forgets the company when the transaction ends, even on a reused connection", async () => {
    const querySql = "SELECT count(*)::integer AS count FROM products";
    const [during] = await forTenant(urls.app, ada, (query) => query<{ count: number }>(querySql));
    const [after] = await withDatabase(urls.app, (query) => query<{ count: number }>(querySql));
    expect([during.count > 0, after.count]).toEqual([true, 0]);
  });

  it("copies only the selected demo company's rows, even for a bypass role", async () => {
    await copyDemo(urls.bypass, "copied-harbor", "stockroom-harbor");
    const count = "SELECT count(*)::integer AS n FROM products WHERE org_id = $1";
    expect(await sql(count, ["copied-harbor"])).toEqual(await sql(count, ["stockroom-harbor"]));
  });
});

// Every business tool must be listed here, so a new tool cannot skip cross-tenant checks.
const calls: Record<string, object[]> = {
  list_stock: [{}, { lowStockOnly: true, limit: 10 }],
  get_product: [{ productId: 1 }],
  record_stock_movement: [{ productId: 1, locationId: 1, quantityDelta: 1, reason: "adjustment", note: "iso" }],
  list_suppliers: [{}],
  save_location: [{ code: "ISO-LOC", name: "Isolation Depot" }],
  save_supplier: [{ name: "Isolation Supplier", contactEmail: "iso@example.com", leadTimeDays: 4, paymentTerms: "Net 30" }],
  save_product: [{
    sku: "ISO-SKU-01",
    name: "Isolation Widget",
    category: "Dry Goods",
    unit: "box",
    reorderPoint: 10,
    reorderQuantity: 25,
    supplierPrices: [{ supplierId: 1, unitCost: 9.5, minOrderQty: 10, preferred: true }],
  }],
  add_to_po_draft: [{ supplierId: 1, locationId: 1, items: [{ productId: 1, quantity: 50 }] }],
  view_po_draft: [{}],
  clear_po_draft: [{}],
  submit_po_draft: [{}],
  open_reorder_form: [{}],
  list_purchase_orders: [{}, { limit: 10 }],
  get_purchase_order: [{ poId: 1001 }],
  approve_purchase_order: [{ poId: 1001 }],
  receive_purchase_order: [{ poId: 1002 }],
  cancel_purchase_order: [{ poId: 1001 }],
  show_inventory_dashboard: [{
    title: "Tenant Dashboard",
    sections: [
      { kind: "kpis", metrics: ["total_skus", "low_stock_skus", "stock_value", "open_pos", "pending_approval_pos"] },
      { kind: "category_chart" },
      { kind: "stock_table", limit: 5 },
      { kind: "po_table", limit: 5 },
    ],
  }],
  get_company_settings: [{}],
  update_company_settings: [{ defaultLeadTimeDays: 6 }],
  get_reorder_guide: [{}],
  update_playbook: [{ orderWindow: "Mondays 11:00" }],
  list_audit_log: [{}, { result: "ok", limit: 10 }],
};
// These read D1; company.test.ts checks them.
const membershipTools = ["list_my_companies", "list_company_members", "invite_member", "remove_member"];
const showsNames = ["list_stock", "get_product", "list_suppliers", "open_reorder_form", "list_purchase_orders", "show_inventory_dashboard", "view_po_draft", "get_reorder_guide"];

describe("the tools", () => {
  beforeEach(async () => { await resetRateLimit(ada, ben); });

  async function withoutPolicies(person: Person, name: string, args: object): Promise<ToolResult> {
    await resetRateLimit(person);
    const server = () => createServer(envWith(urls.bypass), { ...person, role: "manager" });
    return confirmWith(async (nextArgs) => {
      const response = await createMcpHandler(server, { route: "/mcp" })
        .fetch(mcpRequest(person, "tools/call", { name, arguments: nextArgs }));
      return (await response.json<{ result: ToolResult }>()).result;
    }, args as Record<string, unknown>);
  }

  it("covers every registered tool", async () => {
    const { tools } = (await rpc(ada, "tools/list")).result;
    expect([...Object.keys(calls), ...membershipTools].sort()).toEqual(tools.map(({ name }: { name: string }) => name).sort());
  });

  it("isolates approve, receive and cancel when two companies share the exact same po_id, without RLS policies", async () => {
    const sharedPoId = 88_888;
    for (const person of [ada, ben]) {
      await sql(
        `INSERT INTO purchase_orders (org_id, po_id, supplier_id, location_id, status, submitted_by)
         VALUES ($1, $2, 1, 1, 'submitted', 'seed-staff')`,
        [person.orgId, sharedPoId],
      );
      await sql(
        `INSERT INTO purchase_order_lines (org_id, po_id, product_id, quantity, unit_cost)
         VALUES ($1, $2, 1, 5, 10.00)`,
        [person.orgId, sharedPoId],
      );
    }

    // Approve Ada's sharedPoId without RLS -> Ben's remains submitted.
    expect((await withoutPolicies(ada, "approve_purchase_order", { poId: sharedPoId })).isError).not.toBe(true);
    expect(await sql("SELECT status FROM purchase_orders WHERE org_id = $1 AND po_id = $2", [ada.orgId, sharedPoId])).toEqual([{ status: "approved" }]);
    expect(await sql("SELECT status FROM purchase_orders WHERE org_id = $1 AND po_id = $2", [ben.orgId, sharedPoId])).toEqual([{ status: "submitted" }]);

    // Receive Ada's sharedPoId without RLS -> Ben's stays untouched and receives no stock movement.
    expect((await withoutPolicies(ada, "receive_purchase_order", { poId: sharedPoId })).isError).not.toBe(true);
    expect(await sql("SELECT status FROM purchase_orders WHERE org_id = $1 AND po_id = $2", [ada.orgId, sharedPoId])).toEqual([{ status: "received" }]);
    expect(await sql("SELECT status FROM purchase_orders WHERE org_id = $1 AND po_id = $2", [ben.orgId, sharedPoId])).toEqual([{ status: "submitted" }]);

    // Cancel Ben's sharedPoId without RLS -> Ada's stays received.
    expect((await withoutPolicies(ben, "cancel_purchase_order", { poId: sharedPoId })).isError).not.toBe(true);
    expect(await sql("SELECT status FROM purchase_orders WHERE org_id = $1 AND po_id = $2", [ben.orgId, sharedPoId])).toEqual([{ status: "cancelled" }]);
    expect(await sql("SELECT status FROM purchase_orders WHERE org_id = $1 AND po_id = $2", [ada.orgId, sharedPoId])).toEqual([{ status: "received" }]);

    await sql("DELETE FROM stock_movements WHERE reference_id = $1", [String(sharedPoId)]);
    await sql("DELETE FROM purchase_order_lines WHERE po_id = $1", [sharedPoId]);
    await sql("DELETE FROM purchase_orders WHERE po_id = $1", [sharedPoId]);
  });

  it.each(Object.keys(calls))("%s returns only the caller's company, with or without row-level security", async (name) => {
    const draftSeed = { supplierId: 1, locationId: 1, items: [{ productId: 1, quantity: 50 }] };

    for (const args of calls[name]) {
      if (["view_po_draft", "clear_po_draft", "submit_po_draft"].includes(name)) {
        for (const person of [ada, ben]) await callTool(person, "add_to_po_draft", draftSeed);
      } else if (name === "add_to_po_draft") {
        for (const person of [ada, ben]) await callConfirmedTool(person, "clear_po_draft");
      }

      if (name === "get_purchase_order") {
        const adaRes = await callTool(ada, name, { poId: 1001 });
        const benRes = await callTool(ben, name, { poId: 1004 });
        expect(adaRes.isError).not.toBe(true);
        expect(benRes.isError).not.toBe(true);
        expect(JSON.stringify(adaRes)).toContain("ALPHA");
        expect(JSON.stringify(adaRes)).not.toContain("BETA");
        expect(JSON.stringify(benRes)).toContain("BETA");
        expect(JSON.stringify(benRes)).not.toContain("ALPHA");
        // Cross-PO probe without RLS returns error.
        expect((await withoutPolicies(ada, name, { poId: 1004 })).isError).toBe(true);
        expect((await withoutPolicies(ada, name, { poId: 1001 })).structuredContent).toEqual(adaRes.structuredContent);
        continue;
      }

      if (name === "approve_purchase_order" || name === "receive_purchase_order" || name === "cancel_purchase_order") {
        const makePo = async (person: Person) => {
          await callTool(person, "add_to_po_draft", draftSeed);
          const sub = await callTool(person, "submit_po_draft");
          return sub.structuredContent.order.poId as number;
        };
        const [adaPo, benPo] = [await makePo(ada), await makePo(ben)];
        if (name === "receive_purchase_order") {
          await callConfirmedTool(ada, "approve_purchase_order", { poId: adaPo });
          await callConfirmedTool(ben, "approve_purchase_order", { poId: benPo });
        }
        const [mine, other] = [
          await callConfirmedTool(ada, name, { poId: adaPo }),
          await callConfirmedTool(ben, name, { poId: benPo }),
        ];
        expect(mine.isError, JSON.stringify(mine.content)).not.toBe(true);
        expect(other.isError, JSON.stringify(other.content)).not.toBe(true);
        expect(JSON.stringify(mine)).not.toContain("BETA");
        expect(JSON.stringify(other)).not.toContain("ALPHA");
        // Calling against the other company's PO without RLS fails cleanly.
        expect((await withoutPolicies(ada, name, { poId: benPo })).isError).toBe(true);
        continue;
      }

      if (name === "list_audit_log") {
        const [mine, other] = [await callTool(ada, name, args), await callTool(ben, name, args)];
        expect(mine.isError).not.toBe(true);
        expect(other.isError).not.toBe(true);
        const actorsOf = (r: ToolResult) => (r.structuredContent.entries as { actor: string }[]).map((e) => e.actor);
        expect(actorsOf(mine)).not.toContain(ben.userId);
        expect(actorsOf(other)).not.toContain(ada.userId);
        const maxId = (mine.structuredContent.entries as { id: number }[])[0].id;
        const unprotected = (await withoutPolicies(ada, name, { ...args, limit: 100 })).structuredContent;
        expect((unprotected.entries as { actor: string }[]).every((e) => e.actor !== ben.userId)).toBe(true);
        const aligned = (unprotected.entries as { id: number }[]).filter((e) => e.id <= maxId).slice(0, mine.structuredContent.entries.length);
        expect(aligned).toEqual(mine.structuredContent.entries);
        continue;
      }

      if (name === "record_stock_movement") {
        const [mine, other] = [await callTool(ada, name, args), await callTool(ben, name, args)];
        expect(mine.isError).not.toBe(true);
        expect(other.isError).not.toBe(true);
        const unprotected = await withoutPolicies(ada, name, args);
        expect(unprotected.isError).not.toBe(true);
        expect(unprotected.structuredContent.onHandTotal).toBe(mine.structuredContent.onHandTotal + 1);
        continue;
      }

      const [mine, other] = [
        await callConfirmedTool(ada, name, args as Record<string, unknown>),
        await callConfirmedTool(ben, name, args as Record<string, unknown>),
      ];
      expect(mine.isError, `${name} ada: ${JSON.stringify(mine.content)}`).not.toBe(true);
      expect(other.isError, `${name} ben: ${JSON.stringify(other.content)}`).not.toBe(true);
      expect(JSON.stringify(mine), name).not.toContain("BETA");
      expect(JSON.stringify(other), name).not.toContain("ALPHA");
      if (showsNames.includes(name)) {
        expect(JSON.stringify(mine), name).toContain("ALPHA");
        expect(JSON.stringify(other), name).toContain("BETA");
      }

      if (name === "add_to_po_draft") await callConfirmedTool(ada, "clear_po_draft");
      if (["clear_po_draft", "submit_po_draft"].includes(name)) await callTool(ada, "add_to_po_draft", draftSeed);

      const unprotected = (await withoutPolicies(ada, name, args)).structuredContent;
      if (name === "submit_po_draft") {
        expect(unprotected.order.supplierName).toBe(mine.structuredContent.order.supplierName);
        expect(unprotected.order.lines).toEqual(mine.structuredContent.order.lines);
      } else {
        expect(unprotected, name).toEqual(mine.structuredContent);
      }
    }
  });
});
