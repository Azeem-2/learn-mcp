import { beforeAll, describe, expect, it } from "vitest";
import { copyDemo } from "../scripts/copy-demo";
import { callTool } from "./mcp-http";
import { connect } from "./oauth";
import type { Person } from "./oauth";
import { sql, urls } from "./sql";

let ada: Person;
beforeAll(async () => {
  ada = await connect("Ada");
  await copyDemo(urls.owner, ada.orgId, "stockroom-northwind");
});

describe("list_stock, get_product and list_suppliers", () => {
  it("lists stock with pagination, onOrder, low-stock filtering, category/search/location filters, and matching lowStockCount text", async () => {
    const page1Reply = await callTool(ada, "list_stock", { limit: 2 });
    const page1 = page1Reply.structuredContent;
    expect(page1.items).toHaveLength(2);
    expect(page1.nextCursor).toBe(String(page1.items[1].productId));
    expect(page1.lowStockCount).toBe(3);
    expect(page1Reply.content[0].text).toContain("across the company");
    // Product 1 has 60 on submitted PO 1001; product 2 has 0 on order.
    expect(page1.items[0].onOrder).toBe(60);
    expect(page1.items[1].onOrder).toBe(0);

    const page2 = (await callTool(ada, "list_stock", { limit: 2, cursor: page1.nextCursor })).structuredContent;
    expect(page2.items).toHaveLength(2);
    expect(page2.items[0].productId).toBeGreaterThan(page1.items[1].productId);
    // Product 3 has 30 on approved PO 1002; product 4 has 40 on submitted PO 1001.
    expect(page2.items[0].onOrder).toBe(30);
    expect(page2.items[1].onOrder).toBe(40);

    const lowOnly = (await callTool(ada, "list_stock", { lowStockOnly: true })).structuredContent;
    expect(lowOnly.items.length).toBeGreaterThan(0);
    expect(lowOnly.items.every((item: { isLowStock: boolean }) => item.isLowStock)).toBe(true);

    const beveragesReply = await callTool(ada, "list_stock", { category: "Beverages" });
    expect(beveragesReply.structuredContent.lowStockCount).toBe(1);
    expect(beveragesReply.content[0].text).toContain("matching these filters");
    expect(beveragesReply.content[0].text).not.toContain("across the company");

    const spicesReply = await callTool(ada, "list_stock", { category: "Spices" });
    expect(spicesReply.structuredContent.items.map((i: { sku: string }) => i.sku)).toEqual(["NW-SPC-04"]);
    expect(spicesReply.structuredContent.lowStockCount).toBe(1);

    const espressoReply = await callTool(ada, "list_stock", { search: "espresso" });
    expect(espressoReply.structuredContent.lowStockCount).toBe(0);
    expect(espressoReply.content[0].text).toContain("matching these filters");
    expect(espressoReply.content[0].text).not.toContain("across the company");

    const searched = (await callTool(ada, "list_stock", { search: "olive" })).structuredContent;
    expect(searched.items.map((i: { sku: string }) => i.sku)).toEqual(["NW-OIL-03"]);

    // Location 2 (COLD) has 5 SKUs at/below threshold; text must not say "across the company".
    const coldReply = await callTool(ada, "list_stock", { locationId: 2 });
    expect(coldReply.structuredContent.lowStockCount).toBe(5);
    expect(coldReply.content[0].text).toContain("matching these filters");
    expect(coldReply.content[0].text).not.toContain("across the company");
  });

  it("looks up product details with onOrder, member names, matching seed receipt for PO 1003, and lists suppliers", async () => {
    const bySku = (await callTool(ada, "get_product", { sku: "nw-tea-01" })).structuredContent;
    expect(bySku.product.productId).toBe(1);
    expect(bySku.onHandTotal).toBe(15); // 35 initial - 20 sale
    expect(bySku.onOrder).toBe(60); // PO 1001 submitted
    expect(bySku.byLocation.length).toBe(2);
    expect(bySku.suppliers.length).toBe(1);
    expect(bySku.recentMovements.length).toBe(2);
    // Seed movements belong to no current company member -> "Former member", never raw "seed".
    expect(bySku.recentMovements.every((m: { createdBy: string }) => m.createdBy === "Former member")).toBe(true);

    // Seed data item 7: product 5 (Flour) has 85 on hand, 0 on order, and a receipt movement for PO 1003 (+100).
    const flour = (await callTool(ada, "get_product", { sku: "NW-FLR-05" })).structuredContent;
    expect(flour.onHandTotal).toBe(85);
    expect(flour.onOrder).toBe(0);
    expect(flour.recentMovements).toEqual(expect.arrayContaining([
      expect.objectContaining({
        reason: "receipt",
        referenceType: "purchase_order_receipt",
        referenceId: "1003",
        quantityDelta: 100,
        createdBy: "Former member",
      }),
    ]));

    const byId = (await callTool(ada, "get_product", { productId: 1 })).structuredContent;
    expect(byId.product.sku).toBe("NW-TEA-01");

    expect((await callTool(ada, "get_product", { sku: "DOES-NOT-EXIST" })).isError).toBe(true);

    const allSuppliers = (await callTool(ada, "list_suppliers")).structuredContent.suppliers;
    expect(allSuppliers).toHaveLength(3);
    const cardamomSuppliers = (await callTool(ada, "list_suppliers", { productId: 4 })).structuredContent.suppliers;
    expect(cardamomSuppliers).toHaveLength(2);
  });
});

describe("record_stock_movement and non-negative stock", () => {
  it("records inbound/outbound movements and refuses single or simultaneous movements that would go negative", async () => {
    // Product 2 (Espresso Beans) starts with 65 units at location 1.
    const added = await callTool(ada, "record_stock_movement", {
      productId: 2,
      locationId: 1,
      quantityDelta: 5,
      reason: "adjustment",
      note: "Recount +5",
    });
    expect(added.isError).not.toBe(true);
    expect(added.structuredContent.onHandAtLocation).toBe(70);
    expect(added.structuredContent.movement.createdBy).toBe("Ada");
    expect(added.structuredContent.movement.createdBy).not.toBe(ada.userId);

    // Single oversized deduction is cleanly refused and leaves stock unchanged.
    const tooMuch = await callTool(ada, "record_stock_movement", {
      productId: 2,
      locationId: 1,
      quantityDelta: -71,
      reason: "sale",
    });
    expect(tooMuch.isError).toBe(true);
    expect(tooMuch.content[0].text).toMatch(/insufficient stock/i);

    // Fire 5 simultaneous -20 movements against 70 units: at most 3 can succeed (leaving 10 >= 0), 2 must fail.
    const concurrent = await Promise.all(
      Array.from({ length: 5 }, (_, i) =>
        callTool(ada, "record_stock_movement", {
          productId: 2,
          locationId: 1,
          quantityDelta: -20,
          reason: "sale",
          note: `concurrent-${i}`,
        })),
    );
    const succeeded = concurrent.filter((r) => !r.isError);
    const failed = concurrent.filter((r) => r.isError);
    expect(succeeded).toHaveLength(3);
    expect(failed).toHaveLength(2);
    for (const refusal of failed) expect(refusal.content[0].text).toMatch(/insufficient stock/i);

    const [{ sum }] = await sql(
      "SELECT COALESCE(SUM(quantity_delta), 0)::integer AS sum FROM stock_movements WHERE org_id = $1 AND product_id = 2 AND location_id = 1",
      [ada.orgId],
    );
    expect(sum).toBe(10);
    expect(sum).toBeGreaterThanOrEqual(0);
  });
});

describe("show_inventory_dashboard", () => {
  it("composes KPIs, category chart, stock table and PO table from intent", async () => {
    const reply = await callTool(ada, "show_inventory_dashboard", {
      title: "Weekly Stockroom Overview",
      sections: [
        { kind: "kpis", metrics: ["total_skus", "low_stock_skus", "stock_value", "open_pos", "pending_approval_pos"] },
        { kind: "category_chart" },
        { kind: "stock_table", lowStockOnly: true, limit: 5 },
        { kind: "po_table", status: "submitted", limit: 5 },
      ],
    });
    expect(reply.isError).not.toBe(true);
    const board = reply.structuredContent;
    expect(board.title).toBe("Weekly Stockroom Overview");
    expect(board.sections).toHaveLength(4);
    expect(board.sections[0].items).toHaveLength(5);
    expect(board.sections[1].rows.length).toBeGreaterThan(0);
    expect(board.sections[2].items.every((i: { isLowStock: boolean }) => i.isLowStock)).toBe(true);
    expect(board.sections[3].orders.every((o: { status: string }) => o.status === "submitted")).toBe(true);
  });

  it("names the category in a filtered stock table's heading and keeps that table to the category", async () => {
    const reply = await callTool(ada, "show_inventory_dashboard", {
      title: "Beverages",
      sections: [{ kind: "stock_table", category: "Beverages", limit: 25 }],
    });
    expect(reply.isError).not.toBe(true);
    const [table] = reply.structuredContent.sections;
    expect(table.title).toBe("Stock levels in Beverages");
    expect(table.items.length).toBeGreaterThan(0);
    expect(table.items.every((i: { category: string }) => i.category === "Beverages")).toBe(true);
  });
});

describe("catalog management (save_location, save_supplier, save_product)", () => {
  it("lets a new company build and update its catalog safely under concurrent calls without changing stock", async () => {
    const founder = await connect("Founder");

    // Concurrent location creation allocates unique sequential IDs starting at 1.
    const locs = await Promise.all([
      callTool(founder, "save_location", { code: "MAIN", name: "Main Depot" }),
      callTool(founder, "save_location", { code: "COLD", name: "Cold Storage" }),
      callTool(founder, "save_location", { code: "EAST", name: "East Annex" }),
    ]);
    for (const r of locs) expect(r.isError, JSON.stringify(r.content)).not.toBe(true);
    expect(locs.map((r) => r.structuredContent.locationId).sort((a, b) => a - b)).toEqual([1, 2, 3]);

    // Updating by code (case-insensitive) preserves locationId.
    const mainId = locs[0].structuredContent.locationId as number;
    const updatedLoc = await callTool(founder, "save_location", { code: "main", name: "Main Warehouse Updated" });
    expect(updatedLoc.isError).not.toBe(true);
    expect(updatedLoc.structuredContent).toEqual({ locationId: mainId, code: "main", name: "Main Warehouse Updated" });

    // Concurrent supplier creation allocates unique sequential IDs starting at 1.
    const sups = await Promise.all([
      callTool(founder, "save_supplier", { name: "Alpha Roasters", contactEmail: "orders@alpha.example", leadTimeDays: 5, paymentTerms: "Net 45" }),
      callTool(founder, "save_supplier", { name: "Beta Roasters", contactEmail: "orders@beta.example", leadTimeDays: 3 }),
    ]);
    for (const r of sups) expect(r.isError, JSON.stringify(r.content)).not.toBe(true);
    expect(sups.map((r) => r.structuredContent.supplierId).sort((a, b) => a - b)).toEqual([1, 2]);
    const alphaSupId = sups[0].structuredContent.supplierId as number;
    const betaSupId = sups[1].structuredContent.supplierId as number;

    // Updating a supplier omits paymentTerms and keeps "Net 45".
    const updatedSup = await callTool(founder, "save_supplier", {
      name: "alpha roasters",
      contactEmail: "desk@alpha.example",
      leadTimeDays: 4,
    });
    expect(updatedSup.isError).not.toBe(true);
    expect(updatedSup.structuredContent).toMatchObject({ supplierId: alphaSupId, paymentTerms: "Net 45", leadTimeDays: 4 });

    // Concurrent product creation with supplier prices allocates unique sequential IDs and creates 0 stock.
    const prods = await Promise.all([
      callTool(founder, "save_product", {
        sku: "NEW-01",
        name: "Single Origin Coffee",
        category: "Beverages",
        unit: "bag",
        reorderPoint: 15,
        reorderQuantity: 40,
        supplierPrices: [
          { supplierId: alphaSupId, unitCost: 12.5, minOrderQty: 10, preferred: true },
          { supplierId: betaSupId, unitCost: 13.0, minOrderQty: 5, preferred: false },
        ],
      }),
      callTool(founder, "save_product", {
        sku: "NEW-02",
        name: "Matcha Powder",
        category: "Beverages",
        reorderPoint: 10,
        reorderQuantity: 20,
        supplierPrices: [{ supplierId: betaSupId, unitCost: 22.0, minOrderQty: 5, preferred: true }],
      }),
    ]);
    for (const r of prods) expect(r.isError, JSON.stringify(r.content)).not.toBe(true);
    expect(prods.map((r) => r.structuredContent.productId).sort((a, b) => a - b)).toEqual([1, 2]);
    const prod1Id = prods[0].structuredContent.productId as number;

    // Stock starts at 0 until an opening count is recorded with reason "adjustment".
    expect((await callTool(founder, "get_product", { productId: prod1Id })).structuredContent.onHandTotal).toBe(0);
    const opening = await callTool(founder, "record_stock_movement", {
      productId: prod1Id,
      locationId: mainId,
      quantityDelta: 50,
      reason: "adjustment",
      note: "Opening stock count",
    });
    expect(opening.isError).not.toBe(true);
    expect(opening.structuredContent.onHandTotal).toBe(50);

    // Updating product by SKU switches preferred supplier cleanly without violating the unique index.
    const switched = await callTool(founder, "save_product", {
      sku: "new-01",
      name: "Single Origin Coffee Reserve",
      category: "Beverages",
      reorderPoint: 20,
      reorderQuantity: 50,
      supplierPrices: [{ supplierId: betaSupId, unitCost: 11.75, minOrderQty: 8, preferred: true }],
    });
    expect(switched.isError).not.toBe(true);
    expect(switched.structuredContent.productId).toBe(prod1Id);
    expect(switched.structuredContent.unit).toBe("bag");
    const preferredRows = switched.structuredContent.supplierPrices.filter((p: { preferred: boolean }) => p.preferred);
    expect(preferredRows).toEqual([{ supplierId: betaSupId, unitCost: 11.75, minOrderQty: 8, preferred: true }]);

    // Rejects >10 supplier prices, >1 preferred supplier, and unknown supplierId.
    const tooManyPrices = Array.from({ length: 11 }, (_, i) => ({ supplierId: i + 1, unitCost: 5, minOrderQty: 1, preferred: false }));
    expect((await callTool(founder, "save_product", {
      sku: "BAD-1", name: "Bad", category: "Misc", reorderPoint: 1, reorderQuantity: 5, supplierPrices: tooManyPrices,
    })).isError).toBe(true);
    expect((await callTool(founder, "save_product", {
      sku: "BAD-2", name: "Bad", category: "Misc", reorderPoint: 1, reorderQuantity: 5,
      supplierPrices: [
        { supplierId: alphaSupId, unitCost: 5, minOrderQty: 1, preferred: true },
        { supplierId: betaSupId, unitCost: 6, minOrderQty: 1, preferred: true },
      ],
    })).isError).toBe(true);
    const unknownSup = await callTool(founder, "save_product", {
      sku: "BAD-3", name: "Bad", category: "Misc", reorderPoint: 1, reorderQuantity: 5,
      supplierPrices: [{ supplierId: 999, unitCost: 5, minOrderQty: 1, preferred: true }],
    });
    expect(unknownSup.isError).toBe(true);
    expect(unknownSup.content[0].text).toContain("Supplier 999");
  });
});
