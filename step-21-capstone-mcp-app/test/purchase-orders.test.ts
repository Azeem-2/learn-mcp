import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { copyDemo } from "../scripts/copy-demo";
import { callConfirmedTool, callTool, elicitationCapabilities, modern, rpc } from "./mcp-http";
import { connect } from "./oauth";
import type { Person } from "./oauth";
import { sql, urls } from "./sql";

let mgrA: Person;
let mgrB: Person;
let staffUser: Person;
let soloMgr: Person;

const join = (orgId: string, userId: string, role: string) => env.AUTH_DB
  .prepare("INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)")
  .bind(crypto.randomUUID(), orgId, userId, role, new Date().toISOString()).run();

beforeAll(async () => {
  mgrA = await connect("MgrA");
  const rawMgrB = await connect("MgrB");
  const rawStaff = await connect("StaffUser");
  await join(mgrA.orgId, rawMgrB.userId, "admin");
  await join(mgrA.orgId, rawStaff.userId, "member");
  mgrB = await connect("MgrB", { browser: rawMgrB.browser, orgId: mgrA.orgId });
  staffUser = await connect("StaffUser", { browser: rawStaff.browser, orgId: mgrA.orgId });
  await copyDemo(urls.owner, mgrA.orgId, "stockroom-northwind");

  soloMgr = await connect("SoloMgr");
  await copyDemo(urls.owner, soloMgr.orgId, "stockroom-harbor");
});

describe("purchase order lifecycle, separation of duties and idempotency", () => {
  it("enforces manager-only approval, blocks self-approval when another manager exists, and allows a second manager to approve", async () => {
    // Manager A submits a PO from their draft; onOrder increases by 30 immediately.
    const onOrderBefore = (await callTool(staffUser, "get_product", { productId: 1 })).structuredContent.onOrder as number;
    await callTool(mgrA, "add_to_po_draft", { supplierId: 1, locationId: 1, notes: "MgrA rush", items: [{ productId: 1, quantity: 30 }] });
    const submitted = await callTool(mgrA, "submit_po_draft");
    expect(submitted.isError).not.toBe(true);
    const poId = submitted.structuredContent.order.poId as number;
    expect(submitted.structuredContent.order.status).toBe("submitted");
    expect(submitted.structuredContent.order.submittedBy).toBe("MgrA");
    expect(submitted.structuredContent.order.submittedBy).not.toBe(mgrA.userId);
    expect((await callTool(staffUser, "get_product", { productId: 1 })).structuredContent.onOrder).toBe(onOrderBefore + 30);

    // Staff cannot approve or cancel.
    expect((await callConfirmedTool(staffUser, "approve_purchase_order", { poId })).content[0].text).toContain("403 Forbidden");
    expect((await callConfirmedTool(staffUser, "cancel_purchase_order", { poId })).content[0].text).toContain("403 Forbidden");

    // Manager A cannot approve the PO they submitted because Manager B is also a manager.
    const selfApprove = await callConfirmedTool(mgrA, "approve_purchase_order", { poId });
    expect(selfApprove.isError).toBe(true);
    expect(selfApprove.content[0].text).toContain("403 Forbidden");
    expect(selfApprove.content[0].text).toMatch(/cannot approve a purchase order you submitted/i);

    // Receiving before approval is refused.
    const earlyReceive = await callTool(staffUser, "receive_purchase_order", { poId });
    expect(earlyReceive.isError).toBe(true);
    expect(earlyReceive.content[0].text).toMatch(/Only approved purchase orders can be received/i);

    // Manager B approves with confirmation; actor names are returned instead of raw user IDs.
    const approved = await callConfirmedTool(mgrB, "approve_purchase_order", { poId });
    expect(approved.isError).not.toBe(true);
    expect(approved.structuredContent.order.status).toBe("approved");
    expect(approved.structuredContent.order.submittedBy).toBe("MgrA");
    expect(approved.structuredContent.order.approvedBy).toBe("MgrB");
    expect(approved.structuredContent.order.approvedBy).not.toBe(mgrB.userId);

    // Receiving adds stock ONCE even when called twice (or concurrently).
    const before = (await callTool(staffUser, "get_product", { productId: 1 })).structuredContent.onHandTotal as number;
    const [r1, r2] = await Promise.all([
      callTool(staffUser, "receive_purchase_order", { poId }),
      callTool(staffUser, "receive_purchase_order", { poId }),
    ]);
    expect(r1.isError).not.toBe(true);
    expect(r2.isError).not.toBe(true);
    const addedCounts = [r1.structuredContent.movementsAdded, r2.structuredContent.movementsAdded].sort();
    expect(addedCounts).toEqual([0, 1]);
    expect([r1.structuredContent.alreadyReceived, r2.structuredContent.alreadyReceived].sort()).toEqual([false, true]);

    // A third sequential receive also adds zero stock.
    const r3 = await callTool(staffUser, "receive_purchase_order", { poId });
    expect(r3.isError).not.toBe(true);
    expect(r3.structuredContent.alreadyReceived).toBe(true);
    expect(r3.structuredContent.movementsAdded).toBe(0);

    const after = (await callTool(staffUser, "get_product", { productId: 1 })).structuredContent;
    expect(after.onHandTotal).toBe(before + 30);
    // Once received, the 30 units are no longer onOrder.
    expect(after.onOrder).toBe(onOrderBefore);
    expect(r3.structuredContent.order.receivedBy).toBe("StaffUser");

    const receipts = await sql(
      "SELECT count(*)::integer AS n FROM stock_movements WHERE org_id = $1 AND reference_type = 'purchase_order_receipt' AND reference_id = $2",
      [mgrA.orgId, String(poId)],
    );
    expect(receipts).toEqual([{ n: 1 }]);

    // Received PO cannot be cancelled.
    const cancelReceived = await callConfirmedTool(mgrB, "cancel_purchase_order", { poId });
    expect(cancelReceived.isError).toBe(true);
    expect(cancelReceived.content[0].text).toMatch(/already received/i);
  });

  it("allows a company's only manager to approve a purchase order they submitted", async () => {
    await callTool(soloMgr, "add_to_po_draft", { supplierId: 1, locationId: 1, items: [{ productId: 1, quantity: 50 }] });
    const submitted = await callTool(soloMgr, "submit_po_draft");
    const poId = submitted.structuredContent.order.poId as number;

    const approved = await callConfirmedTool(soloMgr, "approve_purchase_order", { poId });
    expect(approved.isError).not.toBe(true);
    expect(approved.structuredContent.order.status).toBe("approved");
  });

  it("cancels a submitted PO with confirmation and supports list_purchase_orders, get_purchase_order and open_reorder_form", async () => {
    await callTool(staffUser, "add_to_po_draft", { supplierId: 2, locationId: 1, items: [{ productId: 3, quantity: 10 }] });
    const poId = (await callTool(staffUser, "submit_po_draft")).structuredContent.order.poId as number;

    const detail = (await callTool(staffUser, "get_purchase_order", { poId })).structuredContent.order;
    expect(detail.poId).toBe(poId);
    expect(detail.lines).toHaveLength(1);

    const cancelled = await callConfirmedTool(mgrA, "cancel_purchase_order", { poId });
    expect(cancelled.isError).not.toBe(true);
    expect(cancelled.structuredContent).toEqual({ poId, cancelled: true });

    const cancelledAgain = await callConfirmedTool(mgrA, "cancel_purchase_order", { poId });
    expect(cancelledAgain.isError).toBe(true);
    expect(cancelledAgain.content[0].text).toContain("already cancelled");

    const listed = (await callTool(staffUser, "list_purchase_orders", { status: "cancelled" })).structuredContent.orders;
    expect(listed.some((o: { poId: number }) => o.poId === poId)).toBe(true);

    const form = (await callTool(staffUser, "open_reorder_form", { supplierId: 1 })).structuredContent;
    expect(form.selectedSupplierId).toBe(1);
    expect(form.locations.length).toBeGreaterThan(0);
    expect(form.suppliers.length).toBeGreaterThan(0);
    expect(form.products.length).toBeGreaterThan(0);
    expect(form.suppliers[0].products).toBeUndefined();
    expect(form.hasExistingDraft).toBe(false);
  });

  it("refuses missing or wrong-status POs before confirmation and re-checks inside the transaction", async () => {
    // Missing PO and wrong-status POs (1002 approved, 1003 received) fail immediately without asking for confirmation.
    for (const [tool, badPoId] of [
      ["approve_purchase_order", 999_999],
      ["approve_purchase_order", 1002],
      ["approve_purchase_order", 1003],
      ["cancel_purchase_order", 999_999],
      ["cancel_purchase_order", 1003],
    ] as const) {
      const elicited = (await rpc(mgrB, "tools/call", { name: tool, arguments: { poId: badPoId } }, modern, 1, elicitationCapabilities)).result;
      expect(elicited.isError, `${tool} #${badPoId} elicit`).toBe(true);
      expect(elicited.resultType, `${tool} #${badPoId} no input_required`).not.toBe("input_required");

      const fallback = await callTool(mgrB, tool, { poId: badPoId });
      expect(fallback.isError, `${tool} #${badPoId} fallback`).toBe(true);
      expect(fallback.structuredContent?.confirmationRequired, `${tool} #${badPoId} no confirm`).toBeUndefined();
    }

    // In-transaction race check: start confirmation while submitted, change status in DB before confirming, then confirm.
    await callTool(staffUser, "add_to_po_draft", { supplierId: 1, locationId: 1, items: [{ productId: 1, quantity: 20 }] });
    const racePoId = (await callTool(staffUser, "submit_po_draft")).structuredContent.order.poId as number;

    const challenge = await callTool(mgrB, "approve_purchase_order", { poId: racePoId });
    expect(challenge.structuredContent?.confirmationRequired).toBe(true);
    const token = challenge.structuredContent.confirmationToken as string;

    await sql("UPDATE purchase_orders SET status = 'cancelled', cancelled_by = 'seed', cancelled_at = now() WHERE org_id = $1 AND po_id = $2", [mgrA.orgId, racePoId]);
    const afterRace = await callTool(mgrB, "approve_purchase_order", {
      poId: racePoId,
      confirmationToken: token,
      confirmationText: String(racePoId),
    });
    expect(afterRace.isError).toBe(true);
    expect(afterRace.content[0].text).toMatch(/cancelled and cannot be approved/i);
  });

  it("shows Former member for removed or external users and never exposes raw user IDs", async () => {
    const seededPo = (await callTool(mgrA, "get_purchase_order", { poId: 1001 })).structuredContent.order;
    expect(seededPo.submittedBy).toBe("Former member");

    // Put another company's real userId on a PO row to prove D1 lookup is strictly scoped to the caller's company.
    await sql("UPDATE purchase_orders SET submitted_by = $3 WHERE org_id = $1 AND po_id = $2", [mgrA.orgId, 1001, soloMgr.userId]);
    const crossCompanyActor = (await callTool(mgrA, "get_purchase_order", { poId: 1001 })).structuredContent.order;
    expect(crossCompanyActor.submittedBy).toBe("Former member");
    expect(crossCompanyActor.submittedBy).not.toContain("SoloMgr");

    // Create a temporary member, record a movement & PO, then remove them -> becomes "Former member".
    const rawTemp = await connect("TempWorker");
    await join(mgrA.orgId, rawTemp.userId, "member");
    const temp = await connect("TempWorker", { browser: rawTemp.browser, orgId: mgrA.orgId });
    await callTool(temp, "record_stock_movement", { productId: 6, locationId: 2, quantityDelta: 2, reason: "adjustment" });
    await callTool(temp, "add_to_po_draft", { supplierId: 2, locationId: 1, items: [{ productId: 3, quantity: 10 }] });
    const tempPoId = (await callTool(temp, "submit_po_draft")).structuredContent.order.poId as number;

    expect((await callTool(mgrA, "get_purchase_order", { poId: tempPoId })).structuredContent.order.submittedBy).toBe("TempWorker");
    await env.AUTH_DB.prepare("DELETE FROM member WHERE organizationId = ? AND userId = ?").bind(mgrA.orgId, rawTemp.userId).run();

    expect((await callTool(mgrA, "get_purchase_order", { poId: tempPoId })).structuredContent.order.submittedBy).toBe("Former member");
    const prod6 = (await callTool(mgrA, "get_product", { productId: 6 })).structuredContent;
    expect(prod6.recentMovements[0].createdBy).toBe("Former member");
  });

  it("loads exact stock and onOrder for >50 products in open_reorder_form, capped at 100 low-stock first for the chosen supplier only", async () => {
    const big = await connect("BigCo");
    await sql("INSERT INTO locations (org_id, location_id, code, name) VALUES ($1, 1, 'MAIN', 'Big Main')", [big.orgId]);
    await sql(
      `INSERT INTO suppliers (org_id, supplier_id, name, contact_email, lead_time_days) VALUES
       ($1, 1, 'Mega Supplier', 'mega@example.com', 5),
       ($1, 2, 'Boutique Supplier', 'boutique@example.com', 2)`,
      [big.orgId],
    );
    // Insert 105 products for supplier 1: products 1..100 have ample stock (50), products 101..105 are low stock (e.g. 5 on hand <= reorder_point 20).
    for (let id = 1; id <= 105; id++) {
      await sql(
        `INSERT INTO products (org_id, product_id, sku, name, category, unit, reorder_point, reorder_quantity)
         VALUES ($1, $2, $3, $4, 'Bulk', 'unit', 20, 40)`,
        [big.orgId, id, `BIG-${String(id).padStart(3, "0")}`, `Bulk Item ${id}`],
      );
      await sql(
        `INSERT INTO supplier_prices (org_id, supplier_id, product_id, unit_cost, min_order_qty, preferred)
         VALUES ($1, 1, $2, 10.00, 10, true)`,
        [big.orgId, id],
      );
      const qty = id > 100 ? 7 : 50;
      await sql(
        `INSERT INTO stock_movements (org_id, product_id, location_id, quantity_delta, reason, created_by)
         VALUES ($1, $2, 1, $3, 'initial', 'seed')`,
        [big.orgId, id, qty],
      );
    }
    // Give product 105 an open PO (onOrder = 40) and give supplier 2 only product 105.
    await sql(
      `INSERT INTO supplier_prices (org_id, supplier_id, product_id, unit_cost, min_order_qty, preferred)
       VALUES ($1, 2, 105, 11.00, 5, false)`,
      [big.orgId],
    );
    await sql(
      `INSERT INTO purchase_orders (org_id, po_id, supplier_id, location_id, status, submitted_by)
       VALUES ($1, 5001, 1, 1, 'submitted', 'seed')`,
      [big.orgId],
    );
    await sql(
      `INSERT INTO purchase_order_lines (org_id, po_id, product_id, quantity, unit_cost)
       VALUES ($1, 5001, 105, 40, 10.00)`,
      [big.orgId],
    );

    // Default supplier 1: capped at 100, low-stock products 101..105 appear FIRST with exact stock (7, not 0) and onOrder (40 on 105).
    const form1 = (await callTool(big, "open_reorder_form", { supplierId: 1 })).structuredContent;
    expect(form1.selectedSupplierId).toBe(1);
    expect(form1.suppliers).toHaveLength(2);
    expect(form1.suppliers[0].products).toBeUndefined();
    expect(form1.products).toHaveLength(100);
    expect(form1.products.slice(0, 5).map((p: { productId: number }) => p.productId)).toEqual([101, 102, 103, 104, 105]);
    expect(form1.products[4]).toMatchObject({ productId: 105, onHand: 7, onOrder: 40, isLowStock: true });
    // Product 60 (well past 50) also shows its exact 50 onHand, not 0.
    const item60 = form1.products.find((p: { productId: number }) => p.productId === 60);
    expect(item60).toMatchObject({ productId: 60, onHand: 50, onOrder: 0, isLowStock: false });

    // Switching to supplier 2 returns only supplier 2's product with exact stock & onOrder, and detects existing draft.
    await callTool(big, "add_to_po_draft", { supplierId: 1, items: [{ productId: 101, quantity: 10 }] });
    const form2 = (await callTool(big, "open_reorder_form", { supplierId: 2 })).structuredContent;
    expect(form2.selectedSupplierId).toBe(2);
    expect(form2.hasExistingDraft).toBe(true);
    expect(form2.products).toHaveLength(1);
    expect(form2.products[0]).toMatchObject({ productId: 105, onHand: 7, onOrder: 40 });
  });
});
