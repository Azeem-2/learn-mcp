import type { App } from "@modelcontextprotocol/ext-apps/react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { callTool as callWidgetTool, money, readResult } from "../widgets/host";
import { OrderForm } from "../widgets/order-form";
import { OrdersTable } from "../widgets/orders-table";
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
  });
});
