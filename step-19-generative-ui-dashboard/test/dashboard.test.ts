import type { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { copyDemo } from "../scripts/copy-demo";
import { forTenant } from "../src/database";
import { createServer } from "../src/server";
import { registerDashboardTools } from "../src/tools/dashboard";
import { untrustedDataNotice } from "../src/tools/shared";
import type { ToolContext } from "../src/tools/shared";
import { callTool, mcpRequest } from "./mcp-http";
import type { ToolResult } from "./mcp-http";
import { connect } from "./oauth";
import type { Person } from "./oauth";
import { envWith, sql, urls } from "./sql";

let ada: Person;
let ben: Person;
const adaReportId = "10000000-0000-4000-8000-000000000019";
const benReportId = "20000000-0000-4000-8000-000000000019";
const badReportId = "30000000-0000-4000-8000-000000000019";

const adaSummary = {
  year: 2026,
  totalOrders: 12,
  totalUnits: 34,
  totalRevenue: 987.65,
  byMonth: [{ name: "2026-04", orders: 12, units: 34, revenue: 987.65 }],
  byProduct: [{ name: "Alpha Spice", orders: 12, units: 34, revenue: 987.65 }],
  byCustomer: [{ name: "Alpha Mart", orders: 12, units: 34, revenue: 987.65 }],
};

const benSummary = {
  year: 2026,
  totalOrders: 5,
  totalUnits: 10,
  totalRevenue: 444.44,
  byMonth: [{ name: "2026-04", orders: 5, units: 10, revenue: 444.44 }],
  byProduct: [{ name: "BETA Pepper", orders: 5, units: 10, revenue: 444.44 }],
  byCustomer: [{ name: "BETA Market", orders: 5, units: 10, revenue: 444.44 }],
};

beforeAll(async () => {
  [ada, ben] = [await connect("Ada"), await connect("Ben")];
  await copyDemo(urls.owner, ada.orgId);
  await copyDemo(urls.owner, ben.orgId);
  for (const table of ["customers", "products"]) {
    await sql(`UPDATE ${table} SET name = 'BETA ' || name WHERE org_id = $1`, [ben.orgId]);
  }
  // Cancel one order in Ada's company so tests verify cancelled orders stay excluded from KPIs, charts and tables.
  await sql("UPDATE orders SET cancelled_at = now() WHERE org_id = $1 AND order_id = 1001", [ada.orgId]);

  await sql(
    `INSERT INTO reports (org_id, report_id, user_id, year, status, current_step, result, approved_by)
     VALUES ($1, $2, $3, 2026, 'published', 'published', $4::jsonb, $3),
            ($5, $6, $7, 2026, 'published', 'published', $8::jsonb, $7),
            ($5, $9, $7, 2025, 'published', 'published', $8::jsonb, $7)`,
    [ada.orgId, adaReportId, ada.userId, JSON.stringify(adaSummary), ben.orgId, benReportId, ben.userId, JSON.stringify(benSummary), "40000000-0000-4000-8000-000000000019"],
  );
  // A corrupted saved report row for 2024 to test savepoint recovery when a section fails unexpectedly.
  await sql(
    `INSERT INTO reports (org_id, report_id, user_id, year, status, current_step, result, approved_by)
     VALUES ($1, $2, $3, 2024, 'published', 'published', '{"corrupted":true}'::jsonb, $3)`,
    [ada.orgId, badReportId, ada.userId],
  );
});

async function withoutPolicies(person: Person, args: Record<string, unknown>): Promise<ToolResult> {
  const server = () => createServer(envWith(urls.bypass), { ...person, role: "admin", tier: "shared", database: "HYPERDRIVE" });
  const response = await createMcpHandler(server, { route: "/mcp" })
    .fetch(mcpRequest(person, "tools/call", { name: "show_dashboard", arguments: args }));
  return (await response.json<{ result: ToolResult }>()).result;
}

describe("show_dashboard", () => {
  it("matches direct SQL queries for every section kind and returns a useful text summary", async () => {
    const from = "2026-04-01";
    const to = "2026-06-30";

    const reply = await callTool(ada, "show_dashboard", {
      title: "Q2 2026 Sales Review",
      from,
      to,
      sections: [
        { kind: "kpis", metrics: ["revenue", "orders", "units", "average_order_value", "active_customers"] },
        { kind: "chart", groupBy: "month" },
        { kind: "table", customer: "harbor", limit: 5 },
        { kind: "report", year: 2026 },
      ],
    });
    expect(reply.isError, JSON.stringify(reply.content)).not.toBe(true);
    const data = reply.structuredContent;
    expect(data.title).toBe("Q2 2026 Sales Review");
    expect(data.from).toBe(from);
    expect(data.to).toBe(to);
    expect(data.sections).toHaveLength(4);

    // 1. KPIs match direct SQL (excluding cancelled order 1001).
    const [sqlKpis] = await sql(
      `SELECT coalesce(round(sum(item.quantity * item.unit_price), 2), 0)::float8 AS revenue,
              count(DISTINCT order_id)::integer AS orders,
              coalesce(sum(item.quantity), 0)::float8 AS units,
              coalesce(round(sum(item.quantity * item.unit_price) / nullif(count(DISTINCT order_id), 0), 2), 0)::float8 AS average_order_value,
              count(DISTINCT customer_id)::integer AS active_customers
       FROM order_items AS item JOIN orders USING (org_id, order_id)
       WHERE item.org_id = $1 AND orders.cancelled_at IS NULL AND order_date >= $2::date AND order_date <= $3::date`,
      [ada.orgId, from, to],
    );
    expect(data.sections[0].items.map((i: { metric: string; value: number }) => [i.metric, i.value])).toEqual([
      ["revenue", Number(sqlKpis.revenue)],
      ["orders", Number(sqlKpis.orders)],
      ["units", Number(sqlKpis.units)],
      ["average_order_value", Number(sqlKpis.average_order_value)],
      ["active_customers", Number(sqlKpis.active_customers)],
    ]);

    // 2. Chart matches direct SQL (and get_sales_summary).
    const sqlMonths = await sql(
      `SELECT to_char(order_date, 'YYYY-MM') AS name,
              count(DISTINCT order_id)::integer AS orders,
              sum(item.quantity)::float8 AS units,
              round(sum(item.quantity * item.unit_price), 2)::float8 AS revenue
       FROM order_items AS item JOIN orders USING (org_id, order_id)
       WHERE item.org_id = $1 AND orders.cancelled_at IS NULL AND order_date >= $2::date AND order_date <= $3::date
       GROUP BY 1 ORDER BY 1 ASC`,
      [ada.orgId, from, to],
    );
    expect(data.sections[1].rows).toEqual(sqlMonths);
    expect(data.sections[1].totalRevenue).toBe(Number(sqlKpis.revenue));

    // Also verify product and customer chart groupings match direct SQL.
    const breakdowns = await callTool(ada, "show_dashboard", {
      title: "Drivers",
      from,
      to,
      sections: [
        { kind: "chart", groupBy: "product" },
        { kind: "chart", groupBy: "customer" },
      ],
    });
    const sqlProducts = await sql(
      `SELECT products.name AS name, count(DISTINCT order_id)::integer AS orders,
              sum(item.quantity)::float8 AS units, round(sum(item.quantity * item.unit_price), 2)::float8 AS revenue
       FROM order_items AS item JOIN orders USING (org_id, order_id) JOIN products USING (org_id, product_id)
       WHERE item.org_id = $1 AND orders.cancelled_at IS NULL AND order_date >= $2::date AND order_date <= $3::date
       GROUP BY 1 ORDER BY revenue DESC, name LIMIT 25`,
      [ada.orgId, from, to],
    );
    const sqlCustomers = await sql(
      `SELECT customers.name AS name, count(DISTINCT order_id)::integer AS orders,
              sum(item.quantity)::float8 AS units, round(sum(item.quantity * item.unit_price), 2)::float8 AS revenue
       FROM order_items AS item JOIN orders USING (org_id, order_id) JOIN customers USING (org_id, customer_id)
       WHERE item.org_id = $1 AND orders.cancelled_at IS NULL AND order_date >= $2::date AND order_date <= $3::date
       GROUP BY 1, customer_id ORDER BY revenue DESC, name LIMIT 25`,
      [ada.orgId, from, to],
    );
    expect(breakdowns.structuredContent.sections[0].rows).toEqual(sqlProducts);
    expect(breakdowns.structuredContent.sections[1].rows).toEqual(sqlCustomers);

    // 3. Table matches direct SQL.
    const sqlOrders = await sql(
      `SELECT order_id AS "orderId", order_date::text AS "orderDate", customers.name AS customer,
              count(*)::integer AS products, round(sum(quantity * unit_price), 2)::float8 AS total
       FROM orders JOIN customers USING (org_id, customer_id) JOIN order_items USING (org_id, order_id)
       WHERE org_id = $1 AND orders.cancelled_at IS NULL
         AND order_date >= $2::date AND order_date <= $3::date
         AND strpos(lower(customers.name), 'harbor') > 0
       GROUP BY order_id, order_date, customers.name
       ORDER BY order_date DESC, order_id DESC LIMIT 5`,
      [ada.orgId, from, to],
    );
    expect(data.sections[2].orders).toEqual(sqlOrders);

    // 4. Saved year report matches direct SQL on reports.
    const [sqlReport] = await sql(
      "SELECT report_id, status, result FROM reports WHERE org_id = $1 AND year = 2026",
      [ada.orgId],
    );
    expect(data.sections[3]).toMatchObject({
      kind: "report",
      year: 2026,
      runId: sqlReport.report_id,
      status: sqlReport.status,
      summary: sqlReport.result,
    });

    // 5. Text fallback is clear and usable without a widget.
    const text = reply.content[0].text;
    expect(text).toContain("Q2 2026 Sales Review (2026-04-01 to 2026-06-30)");
    expect(text).toContain("Key metrics:");
    expect(text).toContain("Revenue by month");
    expect(text).toContain("Orders:");
    expect(text).toContain("Sales report (2026)");
    expect(text).toContain(untrustedDataNotice);
  });

  it("applies a dashboard-wide customer or product filter to KPIs, chart and table alike", async () => {
    const reply = await callTool(ada, "show_dashboard", {
      title: "Harbor dashboard",
      customer: "harbor",
      sections: [
        { kind: "kpis", metrics: ["revenue", "orders"] },
        { kind: "chart", groupBy: "customer" },
        { kind: "table", limit: 25 },
      ],
    });
    expect(reply.isError, JSON.stringify(reply.content)).not.toBe(true);
    const data = reply.structuredContent;
    expect(data.customer).toBe("harbor");
    expect(data.product).toBeNull();

    const [harbor] = await sql(
      `SELECT coalesce(round(sum(item.quantity * item.unit_price), 2), 0)::float8 AS revenue, count(DISTINCT order_id)::integer AS orders
       FROM order_items AS item JOIN orders USING (org_id, order_id) JOIN customers USING (org_id, customer_id)
       WHERE item.org_id = $1 AND orders.cancelled_at IS NULL AND strpos(lower(customers.name), 'harbor') > 0`,
      [ada.orgId],
    );
    const [everyone] = await sql(
      `SELECT round(sum(item.quantity * item.unit_price), 2)::float8 AS revenue
       FROM order_items AS item JOIN orders USING (org_id, order_id) WHERE item.org_id = $1 AND orders.cancelled_at IS NULL`,
      [ada.orgId],
    );
    // The KPIs describe Harbor only, not the whole company.
    expect(Number(harbor.orders)).toBeGreaterThan(0);
    expect(Number(harbor.revenue)).toBeLessThan(Number(everyone.revenue));
    expect(data.sections[0].items.map((i: { value: number }) => i.value)).toEqual([Number(harbor.revenue), Number(harbor.orders)]);
    // The chart has only Harbor's customers, and its total matches the KPIs.
    expect(data.sections[1].totalRevenue).toBe(Number(harbor.revenue));
    for (const row of data.sections[1].rows) expect(row.name.toLowerCase()).toContain("harbor");
    // The table inherits the filter, and every order is Harbor's.
    expect(data.sections[2].filters.customer).toBe("harbor");
    expect(data.sections[2].orders.length).toBeGreaterThan(0);
    for (const order of data.sections[2].orders) expect(order.customer.toLowerCase()).toContain("harbor");
    expect(reply.content[0].text).toContain("only customer");

    // A product filter limits the KPIs to that product's order lines.
    const saffron = await callTool(ada, "show_dashboard", {
      title: "Saffron dashboard",
      product: "saffron",
      sections: [{ kind: "kpis", metrics: ["revenue", "units"] }],
    });
    const [lines] = await sql(
      `SELECT coalesce(round(sum(item.quantity * item.unit_price), 2), 0)::float8 AS revenue, coalesce(sum(item.quantity), 0)::float8 AS units
       FROM order_items AS item JOIN orders USING (org_id, order_id) JOIN products USING (org_id, product_id)
       WHERE item.org_id = $1 AND orders.cancelled_at IS NULL AND strpos(lower(products.name), 'saffron') > 0`,
      [ada.orgId],
    );
    expect(saffron.structuredContent.sections[0].items.map((i: { value: number }) => i.value)).toEqual([Number(lines.revenue), Number(lines.units)]);
  });

  it("never leaks another company's data, even without row-level security", async () => {
    const args = {
      title: "Isolation Check",
      sections: [
        { kind: "kpis", metrics: ["revenue", "orders"] },
        { kind: "chart", groupBy: "customer" },
        { kind: "table", limit: 10 },
        { kind: "report", year: 2026 },
      ],
    };
    const withRls = await callTool(ada, "show_dashboard", args);
    const noRls = await withoutPolicies(ada, args);
    expect(withRls.isError).not.toBe(true);
    expect(noRls.isError).not.toBe(true);
    expect(noRls.structuredContent).toEqual(withRls.structuredContent);
    expect(JSON.stringify(noRls)).not.toContain("BETA");
    expect(JSON.stringify(noRls)).toContain("Alpha Mart");

    // Ben has a 2025 report while Ada does not: even without RLS, Ada gets an error and never Ben's report.
    const missingForAda = await withoutPolicies(ada, {
      title: "2025 Check",
      sections: [{ kind: "report", year: 2025 }],
    });
    expect(missingForAda.isError).not.toBe(true);
    expect(missingForAda.structuredContent.sections[0].error).toContain("No saved sales report for 2025");
    expect(JSON.stringify(missingForAda)).not.toContain("BETA");
  });

  it("isolates a failing section while keeping the other sections working", async () => {
    // Missing report (ToolError) + corrupted saved report (unexpected parse error) between working sections.
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const reply = await callTool(ada, "show_dashboard", {
        title: "Partial Failure Check",
        sections: [
          { kind: "kpis", metrics: ["revenue", "orders"] },
          { kind: "report", year: 1999 },
          { kind: "report", year: 2024 },
          { kind: "table", limit: 3 },
        ],
      });
      expect(reply.isError).not.toBe(true);
      const [kpis, missingReport, brokenReport, table] = reply.structuredContent.sections;

      expect(kpis.error).toBeUndefined();
      expect(kpis.items).toHaveLength(2);
      expect(missingReport.error).toContain("No saved sales report for 1999");
      expect(missingReport.summary).toBeUndefined();
      expect(brokenReport.error).toBe("Could not load this section. Try again shortly.");
      expect(brokenReport.summary).toBeUndefined();
      // The table section after the failed sections still ran cleanly inside the same transaction.
      expect(table.error).toBeUndefined();
      expect(table.orders.length).toBeGreaterThan(0);

      expect(reply.content[0].text).toContain("Error — No saved sales report for 1999");
      expect(reply.content[0].text).toContain("Orders:");
    } finally {
      errorSpy.mockRestore();
    }
  });

  it("keeps the other sections when one section's database query fails", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    type Handler = (args: Record<string, unknown>) => Promise<ToolResult>;
    let handler: Handler | undefined;
    const server = { registerTool: (_name: string, _config: unknown, run: Handler) => { handler = run; } };
    // A real failed query puts the whole transaction in an error state until it is rolled back.
    const inTenant: ToolContext["inTenant"] = (work) => forTenant(urls.app, { orgId: ada.orgId }, (query) =>
      work(((text: string, values?: unknown[]) =>
        text.includes("FROM reports") ? query("SELECT 1 / 0") : query(text, values)) as typeof query));
    const tenant = { ...ada, role: "admin", tier: "shared", database: "HYPERDRIVE" };
    registerDashboardTools(server as unknown as McpServer, { env, tenant, inTenant } as ToolContext);
    try {
      const reply = await handler!({
        title: "Failed query",
        sections: [{ kind: "report", year: 2026 }, { kind: "table", limit: 3 }],
      });
      const [report, table] = reply.structuredContent.sections;
      expect(report.error).toBe("Could not load this section. Try again shortly.");
      expect(table.error).toBeUndefined();
      expect(table.orders.length).toBeGreaterThan(0);
    } finally {
      errorSpy.mockRestore();
    }
  });

  it("enforces section limits, date ranges, strict schemas and rejects SQL/HTML/tenant fields", async () => {
    const invalid: Record<string, unknown>[] = [
      { title: "Empty", sections: [] },
      {
        title: "Too many",
        sections: [
          { kind: "kpis", metrics: ["revenue"] },
          { kind: "chart", groupBy: "month" },
          { kind: "chart", groupBy: "product" },
          { kind: "table", limit: 5 },
          { kind: "report", year: 2026 },
        ],
      },
      { title: "Bad dates", from: "2026-12-01", to: "2026-01-01", sections: [{ kind: "kpis", metrics: ["revenue"] }] },
      { title: "Duplicate metric", sections: [{ kind: "kpis", metrics: ["revenue", "revenue"] }] },
      { title: "No metrics", sections: [{ kind: "kpis", metrics: [] }] },
      { title: "Big limit", sections: [{ kind: "table", limit: 26 }] },
      { title: "Zero limit", sections: [{ kind: "table", limit: 0 }] },
      { title: "   ", sections: [{ kind: "kpis", metrics: ["revenue"] }] },
      { title: "x".repeat(121), sections: [{ kind: "kpis", metrics: ["revenue"] }] },
      { title: "Nul\0title", sections: [{ kind: "kpis", metrics: ["revenue"] }] },
      { title: "Smuggled org", orgId: ben.orgId, sections: [{ kind: "kpis", metrics: ["revenue"] }] },
      { title: "Smuggled sql", sql: "SELECT 1", sections: [{ kind: "kpis", metrics: ["revenue"] }] },
      { title: "Smuggled html", html: "<b>hi</b>", sections: [{ kind: "kpis", metrics: ["revenue"] }] },
      { title: "Smuggled section field", sections: [{ kind: "table", orgId: ben.orgId }] },
      { title: "Unknown kind", sections: [{ kind: "sql", query: "SELECT 1" }] },
    ];
    for (const args of invalid) {
      expect((await callTool(ada, "show_dashboard", args)).isError, JSON.stringify(args)).toBe(true);
    }
  });
});
