import { createMcpHandler } from "agents/mcp/server";
import { introspectWorkflow, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { copyDemo } from "../../scripts/copy-demo";
import { embedProducts } from "../../scripts/embed";
import { setTier } from "../../scripts/set-tier";
import { companyUsageFor } from "../../src/billing/usage";
import { forTenant, withDatabase } from "../../src/database";
import { testEmbed } from "../../src/embeddings";
import { createServer } from "../../src/server";
import { userStateFor } from "../../src/user-state";
import { callConfirmedTool, callTool, confirmWith, mcpRequest, modern, readRpc, rpc, tasksCapabilities } from "../mcp-http";
import type { ToolResult } from "../mcp-http";
import { connect } from "../oauth";
import type { Person } from "../oauth";
import { enterpriseUrls, envWith, sql, sqlAs, urls } from "../sql";

let ada: Person; // Shared tier.
let ben: Person; // Shared tier. Every customer and product is marked BETA.
let eve: Person; // Enterprise tier, in her own database. Everything is marked GAMMA.
let tables: string[];

beforeAll(async () => {
  [ada, ben, eve] = [await connect("Ada"), await connect("Ben"), await connect("Eve")];
  await setTier(urls.owner, eve.orgId, "HYPERDRIVE_ENTERPRISE");
  await copyDemo(urls.owner, ada.orgId);
  for (const [{ orgId }, mark, { owner, admin }] of [[ben, "BETA", urls], [eve, "GAMMA", enterpriseUrls]] as const) {
    await copyDemo(owner, orgId);
    for (const table of ["customers", "products"]) await sql(`UPDATE ${table} SET name = $2 || ' ' || name WHERE org_id = $1`, [orgId, mark], admin);
  }
  // Both shared companies have a rule on the same topic, with its own mark.
  for (const [person, mark] of [[ada, "ALPHA"], [ben, "BETA"], [eve, "GAMMA"]] as const) {
    await callConfirmedTool(person, "add_policy_document", { name: "discounts", text: `Discount limit ${mark} without approval` });
  }
  await embedProducts(urls.owner, ada.orgId, testEmbed);
  await embedProducts(urls.owner, ben.orgId, testEmbed);
  await embedProducts(enterpriseUrls.owner, eve.orgId, testEmbed);
  // One row per company in the tables the demo data doesn't fill.
  for (const [{ orgId }, currency] of [[ben, "SEK"], [ada, "PKR"]] as const) await sql("INSERT INTO company_settings (org_id, currency) VALUES ($1, $2)", [orgId, currency]);
  for (const [{ orgId }, mark, url] of [[ada, "ALPHA", urls.admin], [ben, "BETA", urls.admin], [eve, "GAMMA", enterpriseUrls.admin]] as const) {
    await sql("INSERT INTO company_playbooks (org_id, product_terms) VALUES ($1, $2)", [orgId, [`${mark} term`]], url);
  }
  for (const [person, mark, url] of [[ada, "ALPHA", urls.admin], [ben, "BETA", urls.admin], [eve, "GAMMA", enterpriseUrls.admin]] as const) {
    await sql("INSERT INTO imports (org_id, import_id, user_id, total_rows, status) VALUES ($1, $2, $3, 1, 'finished')", [person.orgId, seedImportId, person.userId], url);
    await sql("INSERT INTO import_rows (org_id, import_id, row_number, status, reason) VALUES ($1, $2, 1, 'failed', $3)", [person.orgId, seedImportId, `${mark} bad row`], url);
    const summary = {
      year: 2026,
      totalOrders: 1,
      totalUnits: 2,
      totalRevenue: 20,
      byMonth: [{ name: "2026-01", orders: 1, units: 2, revenue: 20 }],
      byProduct: [{ name: `${mark} Tea`, orders: 1, units: 2, revenue: 20 }],
      byCustomer: [{ name: `${mark} Mart`, orders: 1, units: 2, revenue: 20 }],
    };
    await sql(
      `INSERT INTO reports (org_id, report_id, user_id, year, status, current_step, result, approved_by)
       VALUES ($1, $2, $3, 2026, 'published', 'published', $4::jsonb, $3)`,
      [person.orgId, seedReportId, person.userId, JSON.stringify(summary)],
      url,
    );
    await sql(
      `INSERT INTO event_outbox (org_id, event_id, position, name, data)
       VALUES ($1, $2, 1, 'order.created', $3::jsonb)`,
      [person.orgId, `evt_seed_${mark.toLowerCase()}`, JSON.stringify({ orderId: 1001, total: 20, customerName: `${mark} Mart` })],
      url,
    );
    await sql(
      `INSERT INTO sales_threshold_events (org_id, month, threshold) VALUES ($1, '2026-01', 10000)`,
      [person.orgId],
      url,
    );
  }
  await sql("INSERT INTO tenants VALUES ($1, 'shared', 'HYPERDRIVE'), ($2, 'shared', 'HYPERDRIVE')", [ada.orgId, ben.orgId]);
  // Seed billing control-plane rows in the shared database for every company so RLS and isolation checks cover them.
  await sql(
    `INSERT INTO company_plans (org_id, plan_id, status) VALUES ($1, 'team', 'active'), ($2, 'business', 'active'), ($3, 'free', 'active')`,
    [ada.orgId, ben.orgId, eve.orgId],
  );
  for (const [person, tag] of [[ada, "a"], [ben, "b"], [eve, "e"]] as const) {
    await sql(
      `INSERT INTO checkout_sessions (org_id, session_id, plan_id, created_by, status) VALUES ($1, $2, 'team', $3, 'completed')`,
      [person.orgId, `cs_seed_${tag}`, person.userId],
    );
    await sql(
      `INSERT INTO stripe_events (org_id, event_id, event_type, event_created) VALUES ($1, $2, 'checkout.session.completed', 100)`,
      [person.orgId, `evt_seed_${tag}`],
    );
  }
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
        WHERE prosecdef AND pronamespace <> 'pg_catalog'::regnamespace AND has_function_privilege('stockroom_app', oid, 'EXECUTE')
          AND oid::regprocedure::text <> 'lookup_billing_company(text,text,text)'`);
    expect(risks).toEqual([]);
    // The single allowed SECURITY DEFINER function pins search_path, returns text only, and denies PUBLIC.
    const [lookupFn] = await sql(`SELECT prorettype::regtype::text AS ret, proconfig,
        has_function_privilege('public', oid, 'EXECUTE') AS public_exec,
        has_function_privilege('stockroom_app', oid, 'EXECUTE') AS app_exec
      FROM pg_proc WHERE oid = 'public.lookup_billing_company(text,text,text)'::regprocedure`);
    expect(lookupFn).toMatchObject({ ret: "text", public_exec: false, app_exec: true });
    expect(lookupFn.proconfig).toEqual(expect.arrayContaining([expect.stringMatching(/^search_path=/)]));
    await expect(sqlAs(urls.app, ada.orgId, "CREATE TABLE mine (id integer)")).rejects.toThrow("permission denied");
    await expect(sqlAs(urls.app, ada.orgId, "SELECT * FROM schema_migrations")).rejects.toThrow("permission denied");
  });

  it("shows and accepts only the set company's rows, in every business table", async () => {
    expect(tables).toEqual(expect.arrayContaining(["customers", "orders", "order_items", "products", "categories", "staging.flat_sales", "imports", "import_rows", "reports", "event_outbox", "sales_threshold_events", "audit_log", "company_plans", "checkout_sessions", "stripe_events"]));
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
    await setTier(urls.bypass, "moved", "HYPERDRIVE_ENTERPRISE");
    await expect(setTier(urls.bypass, "copied", "HYPERDRIVE_ENTERPRISE")).rejects.toThrow("already has rows");
    await expect(setTier(urls.bypass, ada.orgId, "HYPERDRIVE_ENTERPRISE")).rejects.toThrow("already has rows");
  });
});

const seedImportId = "00000000-0000-4000-8000-000000000001";
const seedReportId = "00000000-0000-4000-8000-000000000002";

// Every tool must be listed here, so a new one can't skip these checks.
const calls: Record<string, object[]> = {
  describe_schema: [{}],
  get_sales_summary: [{ groupBy: "month" }, { groupBy: "product" }, { groupBy: "customer", from: "2026-03-01", to: "2026-08-31" }],
  answer_business_question: ["monthly_revenue", "top_products", "best_customers", "revenue_by_category", "revenue_by_city", "average_order_value", "largest_orders", "slowest_products", "quiet_customers", "price_changes"].map((question) => ({ question })),
  compare_designs: [{ question: "monthly_revenue" }, { question: "revenue_by_category" }, { question: "revenue_by_city" }],
  show_dashboard: [{
    title: "Tenant Dashboard",
    sections: [
      { kind: "kpis", metrics: ["revenue", "orders", "units", "average_order_value", "active_customers"] },
      { kind: "chart", groupBy: "product" },
      { kind: "table", limit: 5 },
      { kind: "report", year: 2026 },
    ],
  }],
  list_orders: [{}, { customer: "harbor", product: "oil", limit: 25 }, { cursor: "2026-06-01:1120" }],
  get_order: [{ orderId: 1001 }],
  list_catalog: [{}, { search: "tea" }],
  create_order: [{ customerId: 1, items: [{ productId: 1, quantity: 2 }, { productId: 3, quantity: 1 }] }],
  cancel_order: [{ orderId: 1001 }],
  add_to_draft: [{ customerId: 1, items: [{ productId: 1, quantity: 2 }] }],
  view_draft: [{}],
  clear_draft: [{}],
  submit_draft: [{}],
  bulk_import_orders: [{ csv: "customer_id,product_id,quantity,order_date\n1,1,1,2026-11-01" }],
  get_import_status: [{ importId: seedImportId }],
  start_sales_report: [{ year: 2026 }],
  generate_sales_report: [{ year: 2026 }],
  get_report_status: [{ runId: seedReportId }],
  confirm_sales_report: [{ runId: seedReportId, confirm: true }],
  approve_report: [{ runId: seedReportId }],
  list_recent_events: [{}, { name: "order.created", limit: 10 }],
  open_order_form: [{}],
  search_sales_policy: [{ question: "discount limit without approval" }],
  find_products: [{ need: "something for a spicy curry" }],
  add_policy_document: [{ name: "returns", text: "Return within 30 days" }],
  get_company_settings: [{}],
  update_company_settings: [{ currency: "EUR" }],
  update_company_playbook: [{ monthlyTarget: 50000 }],
  list_audit_log: [{}, { result: "ok", limit: 10 }],
  get_my_plan: [{}],
  upgrade_plan: [{ plan: "business" }],
};
// These read the sign-in database. company.test.ts checks them.
const membershipTools = ["list_my_companies", "list_company_members", "invite_member", "remove_member"];

const showsNames = ["show_dashboard", "list_orders", "get_order", "list_catalog", "open_order_form", "create_order", "view_draft", "submit_draft", "get_import_status", "get_report_status", "list_recent_events", "search_sales_policy", "find_products"];

  // Clears only the write rate-limit counter and monthly usage from the test side so this suite can exercise every tool.
async function resetRateLimit(...people: Person[]) {
  for (const person of people) {
    await runInDurableObject(userStateFor(env, person), (_, state) => {
      const hasTable = [...state.storage.sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'write_calls'")].length > 0;
      if (hasTable) state.storage.sql.exec("DELETE FROM write_calls");
    });
    await runInDurableObject(companyUsageFor(env, person), async (_, state) => {
      await state.storage.deleteAll();
    });
  }
}

describe("the tools", () => {
  beforeEach(async () => { await resetRateLimit(ada, ben, eve); });

  // The same tool for the same person, but through a database role that ignores row-level security.
  async function withoutPolicies(person: Person, name: string, args: object): Promise<ToolResult> {
    await resetRateLimit(person);
    const CACHE = { get: async () => null, put: async () => {}, delete: async () => {} } as unknown as KVNamespace;
    const ORDER_IMPORTS = { send: async () => {}, sendBatch: async () => {} } as unknown as Queue;
    const EVENTS = { send: async () => {}, sendBatch: async () => {} } as unknown as Queue;
    const SALES_REPORTS = {
      create: async (options?: { id?: string }) => ({ id: options?.id ?? "mock" }),
      get: async () => ({ sendEvent: async () => {}, terminate: async () => {} }),
    } as unknown as Env["SALES_REPORTS"];
    const server = () => createServer({ ...envWith(urls.bypass), CACHE, ORDER_IMPORTS, EVENTS, SALES_REPORTS }, { ...person, role: "admin", tier: "shared", database: "HYPERDRIVE" });
    return confirmWith(async (nextArgs) => {
      const response = await createMcpHandler(server, { route: "/mcp" }).fetch(mcpRequest(person, "tools/call", { name, arguments: nextArgs }));
      return (await response.json<{ result: ToolResult }>()).result;
    }, args as Record<string, unknown>);
  }

  it("covers every tool", async () => {
    const { tools } = (await rpc(ada, "tools/list")).result;
    expect([...Object.keys(calls), ...membershipTools].sort()).toEqual(tools.map(({ name }: { name: string }) => name).sort());
  });

  it("reads and changes only the caller's settings, without the policies", async () => {
    await sql("UPDATE company_settings SET currency = 'SEK' WHERE org_id = $1", [ben.orgId]);
    await withoutPolicies(ada, "update_company_settings", { currency: "CHF" });
    expect(await sql("SELECT currency FROM company_settings WHERE org_id = $1", [ben.orgId])).toEqual([{ currency: "SEK" }]);
    expect((await withoutPolicies(ada, "get_company_settings", {})).structuredContent.currency).toBe("CHF");
  });

  it("approves only the caller's report when two companies share a report_id, without the policies", async () => {
    const sharedId = crypto.randomUUID();
    for (const person of [ada, ben]) {
      await sql(
        `INSERT INTO reports (org_id, report_id, user_id, year, status, current_step)
         VALUES ($1, $2, $3, 2026, 'waiting_for_approval', 'wait-for-approval')`,
        [person.orgId, sharedId, person.userId],
      );
    }
    const reply = await withoutPolicies(ada, "approve_report", { runId: sharedId });
    expect(reply.isError).not.toBe(true);
    expect(await sql("SELECT approved_by FROM reports WHERE org_id = $1 AND report_id = $2", [ada.orgId, sharedId])).toEqual([{ approved_by: ada.userId }]);
    expect(await sql("SELECT approved_by FROM reports WHERE org_id = $1 AND report_id = $2", [ben.orgId, sharedId])).toEqual([{ approved_by: null }]);
  });

  it("cancels only the caller's order when two companies share an order_id, without the policies", async () => {
    const sharedOrderId = 99_999;
    for (const person of [ada, ben]) {
      await sql("INSERT INTO orders (org_id, order_id, order_date, customer_id) VALUES ($1, $2, '2026-12-01', 1)", [person.orgId, sharedOrderId]);
      await sql("INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price) VALUES ($1, $2, 1, 1, 10)", [person.orgId, sharedOrderId]);
    }
    const reply = await withoutPolicies(ada, "cancel_order", { orderId: sharedOrderId });
    expect(reply.isError).not.toBe(true);
    expect(reply.structuredContent).toEqual({ orderId: sharedOrderId, cancelled: true });
    const [adaRow] = await sql("SELECT cancelled_at FROM orders WHERE org_id = $1 AND order_id = $2", [ada.orgId, sharedOrderId]);
    const [benRow] = await sql("SELECT cancelled_at FROM orders WHERE org_id = $1 AND order_id = $2", [ben.orgId, sharedOrderId]);
    expect(adaRow.cancelled_at).not.toBeNull();
    expect(benRow.cancelled_at).toBeNull();
    await sql("DELETE FROM order_items WHERE order_id = $1", [sharedOrderId]);
    await sql("DELETE FROM orders WHERE order_id = $1", [sharedOrderId]);
  });

  it("isolates tasks/get, tasks/update and tasks/cancel when two companies share a report_id, without the policies", async () => {
    const sharedId = crypto.randomUUID();
    for (const person of [ada, ben]) {
      await sql(
        `INSERT INTO reports (org_id, report_id, user_id, year, end_year, status, current_step, order_count, input_key)
         VALUES ($1, $2, $3, 2025, 2026, 'waiting_for_confirmation', 'wait-for-confirmation', 10, 'confirm-size')`,
        [person.orgId, sharedId, person.userId],
      );
    }
    const SALES_REPORTS = {
      create: async (options?: { id?: string }) => ({ id: options?.id ?? "mock" }),
      get: async () => ({ sendEvent: async () => {}, terminate: async () => {} }),
    } as unknown as Env["SALES_REPORTS"];
    const taskRpc = async (person: Person, method: string, params: Record<string, unknown>) => {
      const server = () => createServer({ ...envWith(urls.bypass), SALES_REPORTS }, { ...person, role: "admin", tier: "shared", database: "HYPERDRIVE" });
      const response = await createMcpHandler(server, { route: "/mcp" })
        .fetch(mcpRequest(person, method, params, modern, 1, tasksCapabilities));
      return readRpc<{ result?: Record<string, unknown>; error?: { code: number; message: string } }>(response);
    };

    const got = await taskRpc(ada, "tasks/get", { taskId: sharedId });
    expect(got.result?.status).toBe("input_required");
    await taskRpc(ada, "tasks/update", { taskId: sharedId, inputResponses: { "confirm-size": { action: "accept", content: { confirm: true } } } });
    expect(await sql("SELECT input_key FROM reports WHERE org_id = $1 AND report_id = $2", [ada.orgId, sharedId])).toEqual([{ input_key: null }]);
    expect(await sql("SELECT input_key FROM reports WHERE org_id = $1 AND report_id = $2", [ben.orgId, sharedId])).toEqual([{ input_key: "confirm-size" }]);

    await taskRpc(ada, "tasks/cancel", { taskId: sharedId });
    expect(await sql("SELECT status FROM reports WHERE org_id = $1 AND report_id = $2", [ada.orgId, sharedId])).toEqual([{ status: "cancelled" }]);
    expect(await sql("SELECT status FROM reports WHERE org_id = $1 AND report_id = $2", [ben.orgId, sharedId])).toEqual([{ status: "waiting_for_confirmation" }]);
  });

  it("isolates events/poll across companies even without row-level security policies", async () => {
    const pollRpc = async (person: Person, cursor: string | null) => {
      const server = () => createServer({ ...envWith(urls.bypass) }, { ...person, role: "admin", tier: "shared", database: "HYPERDRIVE" });
      const response = await createMcpHandler(server, { route: "/mcp" })
        .fetch(mcpRequest(person, "events/poll", { name: "order.created", cursor }, modern, 1));
      return readRpc<{ result: { events: { data: { customerName: string } }[]; cursor: string } }>(response);
    };
    const zeroCursor = `v1:0:${Date.now()}`;
    const adaEvents = (await pollRpc(ada, zeroCursor)).result.events;
    const benEvents = (await pollRpc(ben, zeroCursor)).result.events;
    expect(adaEvents.some((e) => e.data.customerName.includes("ALPHA"))).toBe(true);
    expect(JSON.stringify(adaEvents)).not.toMatch(/BETA|GAMMA/);
    expect(benEvents.some((e) => e.data.customerName.includes("BETA"))).toBe(true);
    expect(JSON.stringify(benEvents)).not.toMatch(/ALPHA|GAMMA/);
  });

  it("reads only the caller's report when two companies share a report_id, without the policies", async () => {
    await sql("UPDATE reports SET year = 2031 WHERE org_id = $1 AND report_id = $2", [ben.orgId, seedReportId]);
    // Ask as both companies: an unfiltered query returns the same row to each, so one of them gets the wrong year.
    for (const person of [ada, ben]) {
      const [{ year }] = await sql("SELECT year FROM reports WHERE org_id = $1 AND report_id = $2", [person.orgId, seedReportId]);
      expect((await withoutPolicies(person, "get_report_status", { runId: seedReportId })).structuredContent.year).toBe(year);
    }
  });

  it.each(Object.keys(calls))("%s returns only the caller's company, with or without the policies", async (name) => {
    const draftSeed = { customerId: 1, items: [{ productId: 1, quantity: 2 }] };
    for (const args of calls[name]) {
      if (["view_draft", "clear_draft", "submit_draft"].includes(name)) {
        for (const person of [ada, ben, eve]) await callTool(person, "add_to_draft", draftSeed);
      } else if (name === "add_to_draft") {
        for (const person of [ada, ben, eve]) await callConfirmedTool(person, "clear_draft");
      }

      if (name === "cancel_order") {
        const created = await Promise.all([ada, ben, eve].map((person) => callTool(person, "create_order", draftSeed)));
        const orderIds = created.map((result) => result.structuredContent.order.orderId as number);
        const [mine, beta, gamma] = await Promise.all([ada, ben, eve].map((person, index) => callConfirmedTool(person, name, { orderId: orderIds[index] })));
        for (const result of [mine, beta, gamma]) expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
        await sql("UPDATE orders SET cancelled_at = NULL WHERE org_id = $1 AND order_id = $2", [ada.orgId, orderIds[0]]);
        const unprotected = (await withoutPolicies(ada, name, { orderId: orderIds[0] })).structuredContent;
        expect(unprotected).toEqual(mine.structuredContent);
        continue;
      }

      if (name === "start_sales_report" || name === "generate_sales_report") {
        await using workflow = await introspectWorkflow(env.SALES_REPORTS);
        const [mine, beta, gamma] = [await callTool(ada, name, args), await callTool(ben, name, args), await callTool(eve, name, args)];
        for (const result of [mine, beta, gamma]) expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
        const instances = await workflow.get();
        for (const instance of instances) await instance.waitForStepResult({ name: "save-report" });
        const unprotected = (await withoutPolicies(ada, name, args)).structuredContent;
        unprotected.runId = mine.structuredContent.runId;
        expect(unprotected).toEqual(mine.structuredContent);
        continue;
      }

      if (name === "confirm_sales_report") {
        await using workflow = await introspectWorkflow(env.SALES_REPORTS);
        const started = await Promise.all([ada, ben, eve].map((person) => callConfirmedTool(person, "generate_sales_report", { fromYear: 2025, toYear: 2026 })));
        const runIds = started.map((result) => result.structuredContent.runId as string);
        const instances = await workflow.get();
        for (const instance of instances) await instance.waitForStepResult({ name: "count-orders" });

        const [mine, beta, gamma] = await Promise.all([ada, ben, eve].map((person, index) => callTool(person, name, { runId: runIds[index], confirm: true })));
        for (const result of [mine, beta, gamma]) expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
        for (const instance of instances) await instance.waitForStepResult({ name: "save-report" });

        await sql(
          `UPDATE reports SET status = 'waiting_for_confirmation', input_key = 'confirm-size'
           WHERE org_id = $1 AND report_id = $2`,
          [ada.orgId, runIds[0]],
        );
        const unprotected = (await withoutPolicies(ada, name, { runId: runIds[0], confirm: true })).structuredContent;
        expect(unprotected).toEqual(mine.structuredContent);
        continue;
      }

      if (name === "approve_report") {
        await using workflow = await introspectWorkflow(env.SALES_REPORTS);
        const started = await Promise.all([ada, ben, eve].map((person) => callTool(person, "start_sales_report", { year: 2026 })));
        const runIds = started.map((result) => result.structuredContent.runId as string);
        const instances = await workflow.get();
        for (const instance of instances) await instance.waitForStepResult({ name: "save-report" });

        const [mine, beta, gamma] = await Promise.all([ada, ben, eve].map((person, index) => callConfirmedTool(person, name, { runId: runIds[index] })));
        for (const result of [mine, beta, gamma]) expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
        for (const instance of instances) await instance.waitForStatus("complete");

        await sql(
          `UPDATE reports SET status = 'waiting_for_approval', approved_by = NULL
           WHERE org_id = $1 AND report_id = $2`,
          [ada.orgId, runIds[0]],
        );
        const unprotected = (await withoutPolicies(ada, name, { runId: runIds[0] })).structuredContent;
        expect(unprotected).toEqual(mine.structuredContent);
        continue;
      }

      if (name === "upgrade_plan") {
        // Test upgrade_plan isolation with mocked Stripe Checkout and per-company checkout_sessions rows.
        let seq = 0;
        const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
          const id = `cs_test_iso_${++seq}`;
          return Response.json({ id, url: `https://checkout.stripe.com/c/pay/${id}` }, { status: 200 });
        });
        const billingEnv = {
          ...envWith(urls.bypass),
          STRIPE_SECRET_KEY: "sk_test_iso_mock",
          STRIPE_WEBHOOK_SECRET: "whsec_iso_mock",
          STRIPE_PRICE_TEAM: "price_test_team",
          STRIPE_PRICE_BUSINESS: "price_test_business",
        } as unknown as Env;
        try {
          const callUpgrade = async (person: Person, targetEnv: Env) => {
            const tenant = { ...person, role: "admin" as const, tier: "shared" as const, database: "HYPERDRIVE" };
            const res = await createMcpHandler(() => createServer(targetEnv, tenant), { route: "/mcp" })
              .fetch(mcpRequest(person, "tools/call", { name: "upgrade_plan", arguments: { plan: "business" } }));
            return (await readRpc<{ result: ToolResult }>(res)).result;
          };
          const adaReply = await callUpgrade(ada, { ...billingEnv, HYPERDRIVE: env.HYPERDRIVE });
          expect(adaReply.isError).not.toBe(true);
          expect(adaReply.structuredContent.status).toBe("checkout_created");
          const unprotected = await callUpgrade(ada, billingEnv);
          expect(unprotected.isError).not.toBe(true);
          expect(unprotected.structuredContent.status).toBe("checkout_created");
          // Ben is already on Business, so his own plan row (not Ada's Team row) blocks a duplicate Business upgrade.
          const benReply = await callUpgrade(ben, billingEnv);
          expect(benReply.isError).toBe(true);
          expect(benReply.content[0].text).toContain("already on the Business plan");
        } finally {
          fetchSpy.mockRestore();
        }
        continue;
      }

      if (name === "get_my_plan") {
        // Ada is on Team, Ben is on Business, Eve is on Free; each sees only their own plan even without policies.
        const [mine, beta, gamma] = [await callTool(ada, name, args), await callTool(ben, name, args), await callTool(eve, name, args)];
        expect(mine.structuredContent.plan.id).toBe("team");
        expect(beta.structuredContent.plan.id).toBe("business");
        expect(gamma.structuredContent.plan.id).toBe("free");
        expect((await withoutPolicies(ada, name, args)).structuredContent.plan.id).toBe("team");
        continue;
      }

      if (name === "list_audit_log") {
        const [mine, beta, gamma] = [
          await callTool(ada, name, args),
          await callTool(ben, name, args),
          await callTool(eve, name, args),
        ];
        for (const result of [mine, beta, gamma]) expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
        const actorsOf = (result: ToolResult) => (result.structuredContent.entries as { actor: string }[]).map(({ actor }) => actor);
        expect(actorsOf(mine).length).toBeGreaterThan(0);
        expect(actorsOf(mine)).not.toContain(ben.userId);
        expect(actorsOf(mine)).not.toContain(eve.userId);
        expect(actorsOf(beta)).not.toContain(ada.userId);
        expect(actorsOf(gamma)).not.toContain(ada.userId);
        // calling list_audit_log above wrote one new row for Ada; filter to rows at or before mine's newest ID.
        const maxId = (mine.structuredContent.entries as { id: number }[])[0].id;
        const unprotected = (await withoutPolicies(ada, name, { ...args, limit: 100 })).structuredContent;
        expect((unprotected.entries as { actor: string }[]).every(({ actor }) => actor !== ben.userId && actor !== eve.userId)).toBe(true);
        const aligned = (unprotected.entries as { id: number }[]).filter(({ id }) => id <= maxId).slice(0, mine.structuredContent.entries.length);
        expect(aligned).toEqual(mine.structuredContent.entries);
        continue;
      }

      const [mine, beta, gamma] = [
        await callConfirmedTool(ada, name, args as Record<string, unknown>),
        await callConfirmedTool(ben, name, args as Record<string, unknown>),
        await callConfirmedTool(eve, name, args as Record<string, unknown>),
      ];
      for (const result of [mine, beta, gamma]) expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
      expect(JSON.stringify(mine)).not.toMatch(/BETA|GAMMA/);
      expect(JSON.stringify(beta)).not.toContain("GAMMA");
      expect(JSON.stringify(gamma)).not.toContain("BETA");
      if (showsNames.includes(name)) {
        expect(JSON.stringify(beta)).toContain("BETA");
        expect(JSON.stringify(gamma)).toContain("GAMMA");
      }
      if (name === "add_to_draft") await callConfirmedTool(ada, "clear_draft");
      if (["clear_draft", "submit_draft"].includes(name)) await callTool(ada, "add_to_draft", draftSeed);
      // Each query must also filter by company itself, in case a policy is ever missing.
      const unprotected = (await withoutPolicies(ada, name, args)).structuredContent;
      if (name === "create_order" || name === "submit_draft") unprotected.order.orderId -= 1;
      if (name === "bulk_import_orders") unprotected.importId = mine.structuredContent.importId;
      expect(unprotected).toEqual(mine.structuredContent);
    }
  });
});
