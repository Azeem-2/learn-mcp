import { z } from "zod";
import type { Query } from "./database";
import { memberName, resolveMemberNames } from "./membership";
import { quoteUntrusted, ToolError } from "./tools/shared";

export const poStatusSchema = z.enum(["submitted", "approved", "received", "cancelled"]);
export type PoStatus = z.infer<typeof poStatusSchema>;
export const poCursorSchema = z.string().regex(/^[1-9]\d{0,9}$/);

export const poLineSchema = z.strictObject({
  productId: z.int().min(1),
  sku: z.string(),
  productName: z.string(),
  quantity: z.int().min(1),
  unitCost: z.number(),
  lineTotal: z.number(),
});
export type PoLine = z.infer<typeof poLineSchema>;

export const poSummarySchema = z.strictObject({
  poId: z.int().min(1),
  status: poStatusSchema,
  supplierId: z.int().min(1),
  supplierName: z.string(),
  locationId: z.int().min(1),
  locationCode: z.string(),
  lineCount: z.int().min(0),
  totalCost: z.number(),
  submittedAt: z.string(),
});
export type PoSummary = z.infer<typeof poSummarySchema>;

export const poDetailSchema = z.strictObject({
  poId: z.int().min(1),
  status: poStatusSchema,
  supplierId: z.int().min(1),
  supplierName: z.string(),
  locationId: z.int().min(1),
  locationCode: z.string(),
  locationName: z.string(),
  notes: z.string().nullable(),
  submittedBy: z.string(),
  submittedAt: z.string(),
  approvedBy: z.string().nullable(),
  approvedAt: z.string().nullable(),
  receivedBy: z.string().nullable(),
  receivedAt: z.string().nullable(),
  cancelledBy: z.string().nullable(),
  cancelledAt: z.string().nullable(),
  lines: z.array(poLineSchema),
  totalCost: z.number(),
});
export type PoDetail = z.infer<typeof poDetailSchema>;

const toIso = (value: Date | string | null): string | null =>
  value === null ? null : (value instanceof Date ? value : new Date(value)).toISOString();

// Replaces raw user IDs on a purchase order with current company member names (or "Former member").
export async function withOrderMemberNames(db: D1Database, orgId: string, order: PoDetail): Promise<PoDetail> {
  const names = await resolveMemberNames(db, orgId, [order.submittedBy, order.approvedBy, order.receivedBy, order.cancelledBy]);
  return {
    ...order,
    submittedBy: memberName(names, order.submittedBy),
    approvedBy: memberName(names, order.approvedBy),
    receivedBy: memberName(names, order.receivedBy),
    cancelledBy: memberName(names, order.cancelledBy),
  };
}

export async function getPurchaseOrderCheck(query: Query, orgId: string, poId: number) {
  const [row] = await query<{ status: PoStatus; submittedBy: string; supplierName: string; totalCost: number }>(
    `SELECT po.status, po.submitted_by AS "submittedBy", s.name AS "supplierName",
            ROUND(COALESCE(SUM(pol.quantity * pol.unit_cost), 0), 2)::float8 AS "totalCost"
     FROM purchase_orders AS po
     JOIN suppliers AS s ON s.org_id = po.org_id AND s.supplier_id = po.supplier_id
     LEFT JOIN purchase_order_lines AS pol ON pol.org_id = po.org_id AND pol.po_id = po.po_id
     WHERE po.org_id = $1 AND po.po_id = $2
     GROUP BY po.po_id, po.status, po.submitted_by, s.name`,
    [orgId, poId],
  );
  return row ?? null;
}

export async function listPurchaseOrdersPage(
  query: Query,
  orgId: string,
  options: { status?: PoStatus; supplierId?: number; limit: number; beforePoId?: number },
): Promise<{ orders: PoSummary[]; nextCursor: string | null }> {
  const rows = await query<{
    poId: number; status: PoStatus; supplierId: number; supplierName: string;
    locationId: number; locationCode: string; lineCount: number; totalCost: number; submittedAt: Date | string;
  }>(
    `SELECT po.po_id AS "poId", po.status, po.supplier_id AS "supplierId", s.name AS "supplierName",
            po.location_id AS "locationId", l.code AS "locationCode",
            count(pol.product_id)::integer AS "lineCount",
            ROUND(COALESCE(SUM(pol.quantity * pol.unit_cost), 0), 2)::float8 AS "totalCost",
            po.submitted_at AS "submittedAt"
     FROM purchase_orders AS po
     JOIN suppliers AS s ON s.org_id = po.org_id AND s.supplier_id = po.supplier_id
     JOIN locations AS l ON l.org_id = po.org_id AND l.location_id = po.location_id
     LEFT JOIN purchase_order_lines AS pol ON pol.org_id = po.org_id AND pol.po_id = po.po_id
     WHERE po.org_id = $1
       AND ($2::text IS NULL OR po.status = $2)
       AND ($3::integer IS NULL OR po.supplier_id = $3)
       AND ($4::integer IS NULL OR po.po_id < $4)
     GROUP BY po.po_id, po.status, po.supplier_id, s.name, po.location_id, l.code, po.submitted_at
     ORDER BY po.po_id DESC
     LIMIT $5`,
    [orgId, options.status ?? null, options.supplierId ?? null, options.beforePoId ?? null, options.limit + 1],
  );
  const orders = rows.slice(0, options.limit).map((row) => ({ ...row, submittedAt: toIso(row.submittedAt)! }));
  const last = rows.length > options.limit ? orders.at(-1) : undefined;
  return { orders, nextCursor: last ? String(last.poId) : null };
}

export async function getPurchaseOrderDetail(query: Query, orgId: string, poId: number): Promise<PoDetail | null> {
  const [header] = await query<{
    poId: number; status: PoStatus; supplierId: number; supplierName: string;
    locationId: number; locationCode: string; locationName: string; notes: string | null;
    submittedBy: string; submittedAt: Date | string;
    approvedBy: string | null; approvedAt: Date | string | null;
    receivedBy: string | null; receivedAt: Date | string | null;
    cancelledBy: string | null; cancelledAt: Date | string | null;
  }>(
    `SELECT po.po_id AS "poId", po.status, po.supplier_id AS "supplierId", s.name AS "supplierName",
            po.location_id AS "locationId", l.code AS "locationCode", l.name AS "locationName", po.notes,
            po.submitted_by AS "submittedBy", po.submitted_at AS "submittedAt",
            po.approved_by AS "approvedBy", po.approved_at AS "approvedAt",
            po.received_by AS "receivedBy", po.received_at AS "receivedAt",
            po.cancelled_by AS "cancelledBy", po.cancelled_at AS "cancelledAt"
     FROM purchase_orders AS po
     JOIN suppliers AS s ON s.org_id = po.org_id AND s.supplier_id = po.supplier_id
     JOIN locations AS l ON l.org_id = po.org_id AND l.location_id = po.location_id
     WHERE po.org_id = $1 AND po.po_id = $2`,
    [orgId, poId],
  );
  if (!header) return null;

  const lines = await query<PoLine>(
    `SELECT pol.product_id AS "productId", p.sku, p.name AS "productName",
            pol.quantity, pol.unit_cost::float8 AS "unitCost",
            ROUND(pol.quantity * pol.unit_cost, 2)::float8 AS "lineTotal"
     FROM purchase_order_lines AS pol
     JOIN products AS p ON p.org_id = pol.org_id AND p.product_id = pol.product_id
     WHERE pol.org_id = $1 AND pol.po_id = $2
     ORDER BY pol.product_id ASC`,
    [orgId, poId],
  );
  const totalCost = Math.round(lines.reduce((sum, line) => sum + line.lineTotal, 0) * 100) / 100;

  return {
    ...header,
    submittedAt: toIso(header.submittedAt)!,
    approvedAt: toIso(header.approvedAt),
    receivedAt: toIso(header.receivedAt),
    cancelledAt: toIso(header.cancelledAt),
    lines,
    totalCost,
  };
}

export async function insertPurchaseOrderFromDraft(
  query: Query,
  orgId: string,
  userId: string,
  draft: { draftId: string; supplierId: number; locationId: number | null; notes: string | null; items: { productId: number; quantity: number }[] },
): Promise<{ order: PoDetail; duplicate: boolean } | { refusal: string }> {
  // Retrying the same draftId returns the already-created purchase order without creating a second one.
  const [existing] = await query<{ poId: number }>(
    "SELECT po_id AS \"poId\" FROM purchase_orders WHERE org_id = $1 AND draft_id = $2",
    [orgId, draft.draftId],
  );
  if (existing) {
    const order = await getPurchaseOrderDetail(query, orgId, existing.poId);
    if (order) return { order, duplicate: true };
  }

  const [supplier] = await query<{ supplierId: number }>(
    "SELECT supplier_id AS \"supplierId\" FROM suppliers WHERE org_id = $1 AND supplier_id = $2",
    [orgId, draft.supplierId],
  );
  if (!supplier) {
    return { refusal: `No purchase order was created: supplier ${draft.supplierId} was not found. Use list_suppliers to check valid IDs and supplier pricing, then update your draft.` };
  }

  const [location] = draft.locationId !== null
    ? await query<{ locationId: number }>("SELECT location_id AS \"locationId\" FROM locations WHERE org_id = $1 AND location_id = $2", [orgId, draft.locationId])
    : await query<{ locationId: number }>("SELECT location_id AS \"locationId\" FROM locations WHERE org_id = $1 ORDER BY location_id ASC LIMIT 1", [orgId]);
  if (!location) {
    const missing = draft.locationId !== null ? `location ${draft.locationId}` : "a warehouse location";
    return { refusal: `No purchase order was created: ${missing} was not found. Use save_location or check valid IDs, then update your draft.` };
  }

  const productIds = draft.items.map((item) => item.productId);
  const prices = await query<{ productId: number; sku: string; productName: string; unitCost: number; minOrderQty: number }>(
    `SELECT sp.product_id AS "productId", p.sku, p.name AS "productName",
            sp.unit_cost::float8 AS "unitCost", sp.min_order_qty AS "minOrderQty"
     FROM supplier_prices AS sp
     JOIN products AS p ON p.org_id = sp.org_id AND p.product_id = sp.product_id
     WHERE sp.org_id = $1 AND sp.supplier_id = $2 AND sp.product_id = ANY($3::integer[])`,
    [orgId, draft.supplierId, productIds],
  );
  const priceByProduct = new Map(prices.map((row) => [row.productId, row]));
  for (const item of draft.items) {
    const price = priceByProduct.get(item.productId);
    if (!price) {
      return { refusal: `No purchase order was created: supplier price for product ${item.productId} from supplier ${draft.supplierId} was not found. Use list_suppliers to check valid IDs and supplier pricing, then update your draft.` };
    }
    if (item.quantity < price.minOrderQty) {
      return {
        refusal: `No purchase order was created: ${quoteUntrusted(price.productName)} (${quoteUntrusted(price.sku)}) requires a minimum order quantity of ${price.minOrderQty}, but the draft has ${item.quantity}. Update your draft and try again.`,
      };
    }
  }

  const [inserted] = await query<{ poId: number }>(
    `INSERT INTO purchase_orders (org_id, supplier_id, location_id, status, draft_id, notes, submitted_by)
     VALUES ($1, $2, $3, 'submitted', $4, $5, $6)
     ON CONFLICT (org_id, draft_id) WHERE draft_id IS NOT NULL DO NOTHING
     RETURNING po_id AS "poId"`,
    [orgId, draft.supplierId, location.locationId, draft.draftId, draft.notes, userId],
  );
  if (!inserted) {
    const [raced] = await query<{ poId: number }>(
      "SELECT po_id AS \"poId\" FROM purchase_orders WHERE org_id = $1 AND draft_id = $2",
      [orgId, draft.draftId],
    );
    const order = await getPurchaseOrderDetail(query, orgId, raced.poId);
    return { order: order!, duplicate: true };
  }

  for (const item of draft.items) {
    await query(
      `INSERT INTO purchase_order_lines (org_id, po_id, product_id, quantity, unit_cost)
       VALUES ($1, $2, $3, $4, $5)`,
      [orgId, inserted.poId, item.productId, item.quantity, priceByProduct.get(item.productId)!.unitCost],
    );
  }
  const order = await getPurchaseOrderDetail(query, orgId, inserted.poId);
  return { order: order!, duplicate: false };
}

export async function approvePurchaseOrder(
  query: Query,
  orgId: string,
  approverUserId: string,
  poId: number,
  isOnlyManager: boolean,
): Promise<PoDetail> {
  const [row] = await query<{ status: PoStatus; submittedBy: string }>(
    `SELECT status, submitted_by AS "submittedBy"
     FROM purchase_orders WHERE org_id = $1 AND po_id = $2 FOR UPDATE`,
    [orgId, poId],
  );
  if (!row) throw new ToolError(`Purchase order ${poId} was not found.`);
  if (row.status !== "submitted") {
    throw new ToolError(`Purchase order ${poId} is ${row.status} and cannot be approved.`);
  }
  if (row.submittedBy === approverUserId && !isOnlyManager) {
    throw new ToolError("403 Forbidden: you cannot approve a purchase order you submitted. Ask another manager to approve it.");
  }

  await query(
    `UPDATE purchase_orders
     SET status = 'approved', approved_by = $3, approved_at = now()
     WHERE org_id = $1 AND po_id = $2 AND status = 'submitted'`,
    [orgId, poId, approverUserId],
  );
  return (await getPurchaseOrderDetail(query, orgId, poId))!;
}

export async function receivePurchaseOrder(
  query: Query,
  orgId: string,
  userId: string,
  poId: number,
): Promise<{ order: PoDetail; alreadyReceived: boolean; movementsAdded: number }> {
  const [row] = await query<{ status: PoStatus; locationId: number }>(
    `SELECT status, location_id AS "locationId"
     FROM purchase_orders WHERE org_id = $1 AND po_id = $2 FOR UPDATE`,
    [orgId, poId],
  );
  if (!row) throw new ToolError(`Purchase order ${poId} was not found.`);
  if (row.status === "received") {
    return { order: (await getPurchaseOrderDetail(query, orgId, poId))!, alreadyReceived: true, movementsAdded: 0 };
  }
  if (row.status !== "approved") {
    throw new ToolError(`Purchase order ${poId} is ${row.status}. Only approved purchase orders can be received.`);
  }

  await query(
    `UPDATE purchase_orders
     SET status = 'received', received_by = $3, received_at = now()
     WHERE org_id = $1 AND po_id = $2 AND status = 'approved'`,
    [orgId, poId, userId],
  );
  const lines = await query<{ productId: number; quantity: number }>(
    "SELECT product_id AS \"productId\", quantity FROM purchase_order_lines WHERE org_id = $1 AND po_id = $2 ORDER BY product_id ASC",
    [orgId, poId],
  );
  for (const line of lines) {
    await query(
      `INSERT INTO stock_movements (org_id, product_id, location_id, quantity_delta, reason, reference_type, reference_id, note, created_by)
       VALUES ($1, $2, $3, $4, 'receipt', 'purchase_order_receipt', $5, $6, $7)
       ON CONFLICT (org_id, reference_type, reference_id, product_id) WHERE reference_type = 'purchase_order_receipt' DO NOTHING`,
      [orgId, line.productId, row.locationId, line.quantity, String(poId), `Received PO #${poId}`, userId],
    );
  }
  return { order: (await getPurchaseOrderDetail(query, orgId, poId))!, alreadyReceived: false, movementsAdded: lines.length };
}

export async function cancelPurchaseOrder(query: Query, orgId: string, userId: string, poId: number): Promise<void> {
  const [row] = await query<{ status: PoStatus }>(
    "SELECT status FROM purchase_orders WHERE org_id = $1 AND po_id = $2 FOR UPDATE",
    [orgId, poId],
  );
  if (!row) throw new ToolError(`Purchase order ${poId} was not found.`);
  if (row.status === "cancelled") throw new ToolError(`Purchase order ${poId} is already cancelled.`);
  if (row.status === "received") throw new ToolError(`Purchase order ${poId} was already received into stock and cannot be cancelled.`);
  await query(
    `UPDATE purchase_orders
     SET status = 'cancelled', cancelled_by = $3, cancelled_at = now()
     WHERE org_id = $1 AND po_id = $2 AND status IN ('submitted', 'approved')`,
    [orgId, poId, userId],
  );
}
