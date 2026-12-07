import type { App } from "@modelcontextprotocol/ext-apps/react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { applyDateRange, buildDashboardArgs, changeChartGroupBy, Dashboard } from "../widgets/dashboard";
import type { DashboardData } from "../widgets/dashboard";
import { callTool as callWidgetTool, money, readResult } from "../widgets/host";
import { Chart, DataTable, Form, KpiCards, Report } from "../widgets/lib";
import { OrderForm } from "../widgets/order-form";
import { OrdersTable } from "../widgets/orders-table";
import { PlanStatus } from "../widgets/plan-status";
import { SalesChart } from "../widgets/sales-chart";
import { TaskStatus } from "../widgets/task-status";

describe("widget host helpers and components", () => {
  const stubApp = {
    callServerTool: vi.fn(),
    updateModelContext: vi.fn(),
  } as unknown as App;

  it("parses structured results, JSON text fallbacks, tool errors and transport errors", async () => {
    expect(readResult<{ ok: boolean }>({ content: [], structuredContent: { ok: true } })).toEqual({ data: { ok: true } });
    expect(readResult<{ ok: boolean }>({ content: [{ type: "text", text: "Summary" }, { type: "text", text: '{"ok":true}' }] }))
      .toEqual({ data: { ok: true } });
    expect(readResult({ isError: true, content: [{ type: "text", text: "Order not found." }] }))
      .toEqual({ problem: "Order not found." });
    expect(readResult({ content: [{ type: "text", text: "not-json" }] }).problem).toMatch(/could not be shown/i);
    expect(money(1234.5)).toContain("1,234.50");

    const okApp = { callServerTool: async () => ({ content: [], structuredContent: { n: 1 } }) } as unknown as App;
    expect(await callWidgetTool<{ n: number }>(okApp, "list_orders", {})).toEqual({ data: { n: 1 } });
    const downApp = { callServerTool: async () => { throw new Error("network"); } } as unknown as App;
    expect((await callWidgetTool(downApp, "list_orders", {})).problem).toMatch(/could not reach/i);
  });

  it("renders all four widgets safely and escapes outsider text", () => {
    const hostile = "Harbor <script>alert(1)</script>\u202E";

    const emptyOrders = renderToStaticMarkup(createElement(OrdersTable, { first: { orders: [], nextCursor: null }, app: stubApp, input: {} }));
    expect(emptyOrders).toContain("No orders match.");
    const ordersHtml = renderToStaticMarkup(createElement(OrdersTable, {
      first: { orders: [{ orderId: 1001, orderDate: "2026-12-01", customer: hostile, products: 2, total: 42.5 }], nextCursor: "2026-12-01:1001" },
      app: stubApp,
      input: {},
    }));
    expect(ordersHtml).toContain("1001");
    expect(ordersHtml).toContain("Show more");
    expect(ordersHtml).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(ordersHtml).not.toContain("<script>");

    const emptyChart = renderToStaticMarkup(createElement(SalesChart, { groupBy: "month", totalRevenue: 0, rows: [] }));
    expect(emptyChart).toContain("No sales in this period.");
    const monthChart = renderToStaticMarkup(createElement(SalesChart, {
      groupBy: "month",
      totalRevenue: 150,
      rows: [{ name: "2026-11", orders: 2, units: 5, revenue: 50 }, { name: "2026-12", orders: 3, units: 7, revenue: 100 }],
    }));
    expect(monthChart).toContain("Revenue by month");
    expect(monthChart).toContain("2026-11");
    expect(monthChart).toContain("2026-12");
    const productChart = renderToStaticMarkup(createElement(SalesChart, {
      groupBy: "product",
      totalRevenue: 100,
      rows: [{ name: hostile, orders: 1, units: 2, revenue: 100 }],
    }));
    expect(productChart).toContain("Revenue by product");
    expect(productChart).not.toContain("<script>");

    const formHtml = renderToStaticMarkup(createElement(OrderForm, {
      first: { customers: [{ id: 1, name: hostile, city: "Karachi" }], products: [{ id: 2, name: "Tea", price: 12.5 }] },
      app: stubApp,
    }));
    expect(formHtml).toContain("New order");
    expect(formHtml).toContain("Karachi");
    expect(formHtml).toContain("Tea");
    expect(formHtml).not.toContain("<script>");

    const taskHtml = renderToStaticMarkup(createElement(TaskStatus, {
      first: {
        runId: "11111111-1111-4111-8111-111111111111",
        year: 2025,
        toYear: 2026,
        status: "published",
        summary: {
          year: 2025,
          toYear: 2026,
          totalOrders: 4,
          totalUnits: 10,
          totalRevenue: 250,
          byMonth: [{ name: "2026-12", orders: 4, units: 10, revenue: 250 }],
          byProduct: [{ name: hostile, orders: 4, units: 10, revenue: 250 }],
          byCustomer: [{ name: "North Mart", orders: 4, units: 10, revenue: 250 }],
        },
      },
      app: stubApp,
    }));
    expect(taskHtml).toContain("2025–2026");
    expect(taskHtml).toContain("Published");
    expect(taskHtml).toContain("North Mart");
    expect(taskHtml).not.toContain("<script>");

    const planHtml = renderToStaticMarkup(createElement(PlanStatus, {
      data: {
        plan: { id: "team", name: "Team", status: "active", monthlyLimit: 5000, monthlyPriceCents: 2900, currentPeriodEnd: null },
        usage: { month: "2026-12", used: 250, remaining: 4750, percentUsed: 5 },
        billingConfigured: true,
        canUpgrade: true,
        upgradeHint: "To change or manage your plan, ask a company admin to run upgrade_plan in chat. Billing opens on Stripe outside this widget.",
        availablePlans: [
          { id: "free", name: "Free", monthlyPriceCents: 0, monthlyLimit: 500 },
          { id: "team", name: "Team", monthlyPriceCents: 2900, monthlyLimit: 5000 },
        ],
      },
    }));
    expect(planHtml).toContain("Team");
    expect(planHtml).toContain("250");
    expect(planHtml).toContain("5,000");
    expect(planHtml).toContain("upgrade_plan");
    // No checkout form or payment inputs inside the widget.
    expect(planHtml).not.toMatch(/<form|<input|checkout\.stripe\.com/i);

    const chatGptPlanHtml = renderToStaticMarkup(createElement(PlanStatus, {
      data: {
        plan: { id: "free", name: "Free", status: "active", monthlyLimit: 500, currentPeriodEnd: null },
        usage: { month: "2026-12", used: 10, remaining: 490, percentUsed: 2 },
        billingConfigured: false,
        canUpgrade: false,
      },
    }));
    expect(chatGptPlanHtml).toContain("Free");
    expect(chatGptPlanHtml).not.toMatch(/upgrade_plan|stripe|checkout|upgrade|\$29|\$99|\/mo/i);
  });

  it("renders the composable library and Dashboard widget with partial errors and safe escaping", () => {
    const hostile = "Harbor <script>alert(1)</script>\u202E";
    const sampleBoard: DashboardData = {
      title: `Quarterly Review ${hostile}`,
      from: "2026-04-01",
      to: "2026-06-30",
      sections: [
        {
          kind: "kpis",
          title: "Key metrics",
          metrics: ["revenue", "orders"],
          items: [
            { metric: "revenue", label: "Revenue", value: 1234.5, format: "money" },
            { metric: "orders", label: "Orders", value: 8, format: "integer" },
          ],
        },
        {
          kind: "chart",
          title: "Revenue by month",
          groupBy: "month",
          totalRevenue: 1234.5,
          rows: [{ name: "2026-04", orders: 8, units: 20, revenue: 1234.5 }],
        },
        {
          kind: "table",
          title: "Orders",
          filters: { customer: "Harbor", limit: 5 },
          orders: [{ orderId: 1010, orderDate: "2026-04-15", customer: hostile, products: 2, total: 200 }],
          nextCursor: null,
        },
        {
          kind: "report",
          title: "Sales report (2025)",
          year: 2025,
          error: "No saved sales report for 2025.",
        },
      ],
    };

    const html = renderToStaticMarkup(createElement(Dashboard, { first: sampleBoard, app: stubApp }));
    expect(html).toContain("Quarterly Review");
    expect(html).toContain("1,234.50");
    expect(html).toContain("2026-04-01");
    expect(html).toContain("By month");
    expect(html).toContain("1010");
    expect(html).toContain("No saved sales report for 2025.");
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(html).not.toContain("<script>");

    // Direct library components render consistently.
    expect(renderToStaticMarkup(createElement(KpiCards, { title: "KPIs", items: [{ id: "r", label: "Revenue", value: "50.00" }] }))).toContain("50.00");
    expect(renderToStaticMarkup(createElement(DataTable, { title: "Rows", columns: [{ key: "n", label: "Name", render: (r: { n: string }) => r.n }], rows: [], rowKey: () => 0 }))).toContain("No rows to show.");
    expect(renderToStaticMarkup(createElement(Chart, { title: "Sales", orientation: "bars", categoryLabel: "Product", rows: [] }))).toContain("No sales in this period.");
    expect(renderToStaticMarkup(createElement(Form, { title: "Entry", children: "Field" }))).toContain("Entry");
    expect(renderToStaticMarkup(createElement(Report, { title: "Annual", error: "Unavailable" }))).toContain("Unavailable");
  });

  it("calls show_dashboard and notifies the model when date range or chart grouping changes", async () => {
    const board: DashboardData = {
      title: "Q2 Review",
      from: "2026-04-01",
      to: "2026-06-30",
      sections: [
        { kind: "kpis", title: "Key metrics", metrics: ["revenue", "orders"], items: [] },
        { kind: "chart", title: "Revenue by month", groupBy: "month", totalRevenue: 0, rows: [] },
        { kind: "table", title: "Orders", filters: { customer: "Harbor", limit: 10 }, orders: [], nextCursor: null },
      ],
    };

    // Inverted date range fails before calling the server.
    const badRange = await applyDateRange(stubApp, board, "2026-07-01", "2026-06-01");
    expect(badRange.problem).toMatch(/not be after/i);

    const callServerTool = vi.fn(async ({ arguments: args }: { name: string; arguments?: Record<string, unknown> }) => ({
      content: [],
      structuredContent: { ...board, from: (args?.from as string) ?? null, to: (args?.to as string) ?? null },
    }));
    const updateModelContext = vi.fn(async () => ({}));
    const interactiveApp = { callServerTool, updateModelContext } as unknown as App;

    const dateReply = await applyDateRange(interactiveApp, board, "2026-01-01", "2026-03-31");
    expect(dateReply.problem).toBeUndefined();
    expect(callServerTool).toHaveBeenCalledWith({
      name: "show_dashboard",
      arguments: buildDashboardArgs(board, { from: "2026-01-01", to: "2026-03-31" }),
    });
    expect(updateModelContext).toHaveBeenCalledWith({
      content: [{ type: "text", text: expect.stringContaining("2026-01-01 to 2026-03-31") }],
    });

    callServerTool.mockClear();
    updateModelContext.mockClear();

    const groupReply = await changeChartGroupBy(interactiveApp, board, 1, "product");
    expect(groupReply.problem).toBeUndefined();
    expect(callServerTool).toHaveBeenCalledWith({
      name: "show_dashboard",
      arguments: {
        title: "Q2 Review",
        from: "2026-04-01",
        to: "2026-06-30",
        sections: [
          { kind: "kpis", title: "Key metrics", metrics: ["revenue", "orders"] },
          { kind: "chart", title: "Revenue by product", groupBy: "product" },
          { kind: "table", title: "Orders", customer: "Harbor", limit: 10 },
        ],
      },
    });
    expect(updateModelContext).toHaveBeenCalledWith({
      content: [{ type: "text", text: expect.stringContaining("from month to product") }],
    });
  });
});
