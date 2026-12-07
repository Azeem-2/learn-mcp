import type { App } from "@modelcontextprotocol/ext-apps/react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { buildDashboardArgs, changePoSectionStatus, InventoryDashboard, toggleDashboardLowStock } from "../widgets/dashboard";
import type { DashboardData } from "../widgets/dashboard";
import { callTool as callWidgetTool, money, readResult } from "../widgets/host";
import { Chart, DataTable, Form, KpiCards } from "../widgets/lib";
import { PoCard } from "../widgets/po-card";
import { initialLinesFor, fetchSupplierReorderForm, ReorderForm, saveReorderDraft } from "../widgets/reorder-form";
import type { ReorderFormData } from "../widgets/reorder-form";
import { StockTable } from "../widgets/stock-table";

describe("widget host helpers and Stockroom Inventory components", () => {
  const stubApp = {
    callServerTool: vi.fn(),
    updateModelContext: vi.fn(),
  } as unknown as App;

  it("parses structured results, JSON text fallbacks, tool errors and transport errors", async () => {
    expect(readResult<{ ok: boolean }>({ content: [], structuredContent: { ok: true } })).toEqual({ data: { ok: true } });
    expect(readResult<{ ok: boolean }>({ content: [{ type: "text", text: "Summary" }, { type: "text", text: '{"ok":true}' }] }))
      .toEqual({ data: { ok: true } });
    expect(readResult({ isError: true, content: [{ type: "text", text: "PO not found." }] }))
      .toEqual({ problem: "PO not found." });
    expect(readResult({ content: [{ type: "text", text: "not-json" }] }).problem).toMatch(/could not be shown/i);
    expect(money(1234.5)).toContain("1,234.50");

    const okApp = { callServerTool: async () => ({ content: [], structuredContent: { n: 1 } }) } as unknown as App;
    expect(await callWidgetTool<{ n: number }>(okApp, "list_stock", {})).toEqual({ data: { n: 1 } });
    const downApp = { callServerTool: async () => { throw new Error("network"); } } as unknown as App;
    expect((await callWidgetTool(downApp, "list_stock", {})).problem).toMatch(/could not reach/i);
  });

  it("renders all four Stockroom Inventory widgets safely and escapes outsider text", () => {
    const hostile = "Harbor <script>alert(1)</script>\u202E";

    const emptyStock = renderToStaticMarkup(createElement(StockTable, {
      first: { items: [], nextCursor: null, lowStockCount: 0 },
      app: stubApp,
      input: {},
    }));
    expect(emptyStock).toContain("No products match.");

    const stockHtml = renderToStaticMarkup(createElement(StockTable, {
      first: {
        items: [{
          productId: 1,
          sku: "NW-TEA-01",
          name: hostile,
          category: "Beverages",
          unit: "bag",
          onHand: 15,
          onOrder: 60,
          reorderPoint: 25,
          effectiveReorderPoint: 28,
          reorderQuantity: 60,
          isLowStock: true,
          preferredSupplierId: 1,
          preferredSupplierName: "Highland Leaf Co.",
          preferredUnitCost: 14.5,
        }],
        nextCursor: "1",
        lowStockCount: 1,
      },
      app: stubApp,
      input: {},
    }));
    expect(stockHtml).toContain("NW-TEA-01");
    expect(stockHtml).toContain("On order");
    expect(stockHtml).toContain(">60<");
    expect(stockHtml).toContain("1 low-stock SKU(s) across the company");
    expect(stockHtml).toContain("Show more");
    expect(stockHtml).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(stockHtml).not.toContain("<script>");

    // Filtered StockTable subtitle matches what is counted (never says "across the company").
    const filteredStockHtml = renderToStaticMarkup(createElement(StockTable, {
      first: { items: [], nextCursor: null, lowStockCount: 1 },
      app: stubApp,
      input: { category: "Beverages" },
    }));
    expect(filteredStockHtml).toContain("1 low-stock SKU(s) matching these filters");
    expect(filteredStockHtml).not.toContain("across the company");

    const reorderData: ReorderFormData = {
      locations: [{ locationId: 1, code: "MAIN", name: "Main Warehouse" }],
      suppliers: [
        { supplierId: 1, name: hostile, leadTimeDays: 5 },
        { supplierId: 2, name: "Second Supplier", leadTimeDays: 3 },
      ],
      selectedSupplierId: 1,
      products: [{
        productId: 1, sku: "NW-TEA-01", productName: "Assam Tea", unitCost: 14.5,
        minOrderQty: 20, preferred: true, onHand: 15, onOrder: 60, reorderPoint: 25, reorderQuantity: 60, isLowStock: true,
      }],
      lowStockOnly: true,
      hasExistingDraft: true,
    };

    const formHtml = renderToStaticMarkup(createElement(ReorderForm, { first: reorderData, app: stubApp }));
    expect(formHtml).toContain("New purchase order");
    expect(formHtml).toContain("Assam Tea");
    expect(formHtml).toContain("on order 60");
    expect(formHtml).toContain("will replace its lines");
    expect(formHtml).not.toContain("<script>");

    // After a successful submit, all controls in the form are disabled.
    const submittedFormHtml = renderToStaticMarkup(createElement(ReorderForm, {
      first: reorderData,
      app: stubApp,
      initialSubmitted: true,
    }));
    expect(submittedFormHtml).toContain(">Submitted<");
    expect(submittedFormHtml).not.toContain("will replace its lines");
    const buttons = submittedFormHtml.match(/<button\b[^>]*>/g) ?? [];
    const selects = submittedFormHtml.match(/<select\b[^>]*>/g) ?? [];
    const inputs = submittedFormHtml.match(/<input\b[^>]*>/g) ?? [];
    expect(buttons.length).toBeGreaterThan(0);
    expect(selects.length).toBeGreaterThan(0);
    expect(inputs.length).toBeGreaterThan(0);
    for (const tag of [...buttons, ...selects, ...inputs]) {
      expect(tag).toContain("disabled");
    }

    const poHtml = renderToStaticMarkup(createElement(PoCard, {
      first: {
        order: {
          poId: 1002,
          status: "approved",
          supplierId: 2,
          supplierName: hostile,
          locationId: 1,
          locationCode: "MAIN",
          locationName: "Main Warehouse",
          notes: "Urgent <b>check</b>",
          submittedBy: "Ada <script>x</script>",
          submittedAt: "2026-12-01T10:00:00.000Z",
          approvedBy: "Former member",
          approvedAt: "2026-12-02T10:00:00.000Z",
          receivedBy: null,
          receivedAt: null,
          cancelledBy: null,
          cancelledAt: null,
          lines: [{ productId: 3, sku: "NW-OIL-03", productName: "Olive Oil", quantity: 30, unitCost: 38, lineTotal: 1140 }],
          totalCost: 1140,
        },
      },
      app: stubApp,
    }));
    expect(poHtml).toContain("Purchase Order #1002");
    expect(poHtml).toContain("Submitted by Ada &lt;script&gt;x&lt;/script&gt;");
    expect(poHtml).toContain("Approved by Former member");
    expect(poHtml).toContain("Mark received into stock");
    expect(poHtml).toContain("1,140.00");
    expect(poHtml).not.toContain("<script>");
    expect(poHtml).not.toContain("<b>check</b>");
  });

  it("fetches another supplier's products and replaces draft lines from the reorder form helpers", async () => {
    const callServerTool = vi.fn(async () => ({ content: [], structuredContent: { empty: false } }));
    const interactiveApp = { callServerTool, updateModelContext: vi.fn() } as unknown as App;

    await fetchSupplierReorderForm(interactiveApp, 2, true);
    expect(callServerTool).toHaveBeenCalledWith({
      name: "open_reorder_form",
      arguments: { supplierId: 2, lowStockOnly: true },
    });

    callServerTool.mockClear();
    await saveReorderDraft(interactiveApp, {
      supplierId: 1,
      locationId: 1,
      notes: "Weekly",
      items: [{ productId: 1, quantity: 60 }],
    });
    expect(callServerTool).toHaveBeenCalledWith({
      name: "add_to_po_draft",
      arguments: {
        supplierId: 1,
        locationId: 1,
        notes: "Weekly",
        items: [{ productId: 1, quantity: 60 }],
        replace: true,
      },
    });
  });

  it("pre-fills the reorder form only with products that still need ordering, up to the draft's limit", () => {
    const product = (productId: number, change = {}) => ({
      productId, sku: `S-${productId}`, productName: "Tea", unitCost: 1, minOrderQty: 1, preferred: true,
      onHand: 2, onOrder: 0, reorderPoint: 10, reorderQuantity: 20, isLowStock: true, ...change,
    });
    expect(initialLinesFor([product(1, { onOrder: 20 }), product(2)])).toEqual([{ productId: 2, quantity: 20 }]);
    expect(initialLinesFor(Array.from({ length: 40 }, (_, i) => product(i + 1)))).toHaveLength(25);
  });

  it("renders InventoryDashboard with all section types, partial errors, and interactive updates", async () => {
    const hostile = "Harbor <script>alert(1)</script>\u202E";
    const sampleBoard: DashboardData = {
      title: `Stockroom Health ${hostile}`,
      sections: [
        {
          kind: "kpis",
          title: "Inventory KPIs",
          metrics: ["total_skus", "low_stock_skus", "stock_value"],
          items: [
            { metric: "total_skus", label: "Total SKUs", value: 6, format: "integer" },
            { metric: "low_stock_skus", label: "Low-stock SKUs", value: 3, format: "integer" },
            { metric: "stock_value", label: "Stock value (USD)", value: 4250.5, format: "money" },
          ],
        },
        {
          kind: "category_chart",
          title: "Stock value by category",
          totalValue: 4250.5,
          rows: [{ name: "Beverages", skus: 2, units: 80, value: 1387.5 }],
        },
        {
          kind: "stock_table",
          title: "Low-stock items",
          filters: { lowStockOnly: true, limit: 10 },
          items: [{
            productId: 1,
            sku: "NW-TEA-01",
            name: "Assam Tea",
            category: "Beverages",
            unit: "bag",
            onHand: 15,
            onOrder: 60,
            reorderPoint: 25,
            effectiveReorderPoint: 28,
            reorderQuantity: 60,
            isLowStock: true,
            preferredSupplierId: 1,
            preferredSupplierName: "Highland Leaf Co.",
            preferredUnitCost: 14.5,
          }],
          nextCursor: null,
        },
        {
          kind: "po_table",
          title: "Submitted POs",
          filters: { status: "submitted", limit: 10 },
          error: "Section temporarily unavailable.",
        },
      ],
    };

    const html = renderToStaticMarkup(createElement(InventoryDashboard, { first: sampleBoard, app: stubApp }));
    expect(html).toContain("Stockroom Health");
    expect(html).toContain("4,250.50");
    expect(html).toContain("Beverages");
    expect(html).toContain("On order");
    expect(html).toContain(">60<");
    expect(html).toContain("Section temporarily unavailable.");
    expect(html).not.toContain("<script>");

    // Direct library components render consistently.
    expect(renderToStaticMarkup(createElement(KpiCards, { title: "KPIs", items: [{ id: "s", label: "SKUs", value: "6" }] }))).toContain("SKUs");
    expect(renderToStaticMarkup(createElement(DataTable, { title: "Rows", columns: [{ key: "n", label: "Name", render: (r: { n: string }) => r.n }], rows: [], rowKey: () => 0 }))).toContain("No rows to show.");
    expect(renderToStaticMarkup(createElement(Chart, { title: "By category", categoryLabel: "Category", rows: [] }))).toContain("No stock data to chart.");
    expect(renderToStaticMarkup(createElement(Form, { title: "Entry", children: "Field" }))).toContain("Entry");

    // Interactive dashboard filter updates call show_inventory_dashboard and updateModelContext.
    const callServerTool = vi.fn(async () => ({ content: [], structuredContent: sampleBoard }));
    const updateModelContext = vi.fn(async () => ({}));
    const interactiveApp = { callServerTool, updateModelContext } as unknown as App;

    await toggleDashboardLowStock(interactiveApp, sampleBoard, 2, false);
    expect(callServerTool).toHaveBeenCalledWith({
      name: "show_inventory_dashboard",
      arguments: buildDashboardArgs(sampleBoard, { stockLowOnly: { index: 2, lowStockOnly: false } }),
    });
    expect(updateModelContext).toHaveBeenCalled();

    callServerTool.mockClear();
    updateModelContext.mockClear();

    await changePoSectionStatus(interactiveApp, sampleBoard, 3, "approved");
    expect(callServerTool).toHaveBeenCalledWith({
      name: "show_inventory_dashboard",
      arguments: buildDashboardArgs(sampleBoard, { poStatus: { index: 3, status: "approved" } }),
    });
    expect(updateModelContext).toHaveBeenCalled();
  });
});
