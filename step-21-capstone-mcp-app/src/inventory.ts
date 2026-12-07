import { z } from "zod";
import type { Query } from "./database";
import { getSettings } from "./settings";
import { ToolError } from "./tools/shared";

export const movementReasonSchema = z.enum(["receipt", "sale", "adjustment", "damaged"]);
export type MovementReason = z.infer<typeof movementReasonSchema>;

export const stockCursorSchema = z.string().regex(/^[1-9]\d{0,9}$/);

export const stockItemSchema = z.strictObject({
  productId: z.int().min(1),
  sku: z.string(),
  name: z.string(),
  category: z.string(),
  unit: z.string(),
  onHand: z.int().min(0),
  onOrder: z.int().min(0),
  reorderPoint: z.int().min(0),
  effectiveReorderPoint: z.int().min(0),
  reorderQuantity: z.int().min(1),
  isLowStock: z.boolean(),
  preferredSupplierId: z.int().min(1).nullable(),
  preferredSupplierName: z.string().nullable(),
  preferredUnitCost: z.number().nullable(),
});
export type StockItem = z.infer<typeof stockItemSchema>;

export const locationStockSchema = z.strictObject({
  locationId: z.int().min(1),
  code: z.string(),
  name: z.string(),
  onHand: z.int().min(0),
});

export const supplierPriceSchema = z.strictObject({
  supplierId: z.int().min(1),
  supplierName: z.string(),
  leadTimeDays: z.int().min(0),
  unitCost: z.number(),
  minOrderQty: z.int().min(1),
  preferred: z.boolean(),
});

export const movementSchema = z.strictObject({
  movementId: z.int().min(1),
  productId: z.int().min(1),
  locationId: z.int().min(1),
  locationCode: z.string(),
  quantityDelta: z.int(),
  reason: z.string(),
  referenceType: z.string().nullable(),
  referenceId: z.string().nullable(),
  note: z.string().nullable(),
  createdBy: z.string(),
  createdAt: z.string(),
});

export const kpiMetricSchema = z.enum(["total_skus", "low_stock_skus", "stock_value", "open_pos", "pending_approval_pos"]);
export type KpiMetric = z.infer<typeof kpiMetricSchema>;

export const kpiCardSchema = z.strictObject({
  metric: kpiMetricSchema,
  label: z.string(),
  value: z.number(),
  format: z.enum(["money", "integer"]),
});
export type KpiCard = z.infer<typeof kpiCardSchema>;

export const categoryRowSchema = z.strictObject({
  name: z.string(),
  skus: z.int().min(0),
  units: z.int().min(0),
  value: z.number().min(0),
});
export type CategoryRow = z.infer<typeof categoryRowSchema>;

export const reorderSupplierSchema = z.strictObject({
  supplierId: z.int().min(1),
  name: z.string(),
  leadTimeDays: z.int().min(0),
});

export const reorderProductSchema = z.strictObject({
  productId: z.int().min(1),
  sku: z.string(),
  productName: z.string(),
  unitCost: z.number(),
  minOrderQty: z.int().min(1),
  preferred: z.boolean(),
  onHand: z.int().min(0),
  onOrder: z.int().min(0),
  reorderPoint: z.int().min(0),
  reorderQuantity: z.int().min(1),
  isLowStock: z.boolean(),
});

const escapeLike = (text: string) => `%${text.replace(/[\\%_]/g, "\\$&")}%`;

export async function listStockPage(
  query: Query,
  orgId: string,
  options: { lowStockOnly?: boolean; category?: string; search?: string; locationId?: number; limit: number; afterProductId?: number },
): Promise<{ items: StockItem[]; nextCursor: string | null; lowStockCount: number }> {
  const settings = await getSettings(query, orgId);
  const buffer = settings.lowStockBufferPercent;
  const searchPattern = options.search ? escapeLike(options.search) : null;

  const [countRow] = await query<{ lowStockCount: number }>(
    `WITH on_hand AS (
       SELECT product_id, COALESCE(SUM(quantity_delta), 0)::integer AS qty
       FROM stock_movements
       WHERE org_id = $1 AND ($3::integer IS NULL OR location_id = $3)
       GROUP BY product_id
     ),
     filtered AS (
       SELECT p.product_id,
              COALESCE(oh.qty, 0)::integer AS on_hand,
              CEIL(p.reorder_point * (100 + $2) / 100.0)::integer AS threshold
       FROM products AS p
       LEFT JOIN on_hand AS oh ON oh.product_id = p.product_id
       WHERE p.org_id = $1
         AND ($4::text IS NULL OR lower(p.category) = lower($4))
         AND ($5::text IS NULL OR p.name ILIKE $5 ESCAPE '\\' OR p.sku ILIKE $5 ESCAPE '\\')
     )
     SELECT count(*)::integer AS "lowStockCount" FROM filtered WHERE on_hand <= threshold`,
    [orgId, buffer, options.locationId ?? null, options.category ?? null, searchPattern],
  );

  const rows = await query<StockItem>(
    `WITH on_hand AS (
       SELECT product_id, COALESCE(SUM(quantity_delta), 0)::integer AS qty
       FROM stock_movements
       WHERE org_id = $1 AND ($3::integer IS NULL OR location_id = $3)
       GROUP BY product_id
     ),
     on_order AS (
       SELECT pol.product_id, COALESCE(SUM(pol.quantity), 0)::integer AS qty
       FROM purchase_orders AS po
       JOIN purchase_order_lines AS pol
         ON pol.org_id = po.org_id AND pol.po_id = po.po_id
       WHERE po.org_id = $1
         AND po.status IN ('submitted', 'approved')
         AND ($3::integer IS NULL OR po.location_id = $3)
       GROUP BY pol.product_id
     ),
     stock AS (
       SELECT p.product_id AS "productId", p.sku, p.name, p.category, p.unit,
              COALESCE(oh.qty, 0)::integer AS "onHand",
              COALESCE(oo.qty, 0)::integer AS "onOrder",
              p.reorder_point AS "reorderPoint",
              CEIL(p.reorder_point * (100 + $2) / 100.0)::integer AS "effectiveReorderPoint",
              p.reorder_quantity AS "reorderQuantity",
              (COALESCE(oh.qty, 0) <= CEIL(p.reorder_point * (100 + $2) / 100.0)) AS "isLowStock",
              pref.supplier_id AS "preferredSupplierId",
              s.name AS "preferredSupplierName",
              pref.unit_cost::float8 AS "preferredUnitCost"
       FROM products AS p
       LEFT JOIN on_hand AS oh ON oh.product_id = p.product_id
       LEFT JOIN on_order AS oo ON oo.product_id = p.product_id
       LEFT JOIN supplier_prices AS pref
         ON pref.org_id = p.org_id AND pref.product_id = p.product_id AND pref.preferred
       LEFT JOIN suppliers AS s
         ON s.org_id = pref.org_id AND s.supplier_id = pref.supplier_id
       WHERE p.org_id = $1
         AND ($4::text IS NULL OR lower(p.category) = lower($4))
         AND ($5::text IS NULL OR p.name ILIKE $5 ESCAPE '\\' OR p.sku ILIKE $5 ESCAPE '\\')
     )
     SELECT * FROM stock
     WHERE ($6::boolean IS FALSE OR "isLowStock" IS TRUE)
       AND ($7::integer IS NULL OR "productId" > $7)
     ORDER BY "productId" ASC
     LIMIT $8`,
    [
      orgId,
      buffer,
      options.locationId ?? null,
      options.category ?? null,
      searchPattern,
      options.lowStockOnly ?? false,
      options.afterProductId ?? null,
      options.limit + 1,
    ],
  );

  const items = rows.slice(0, options.limit);
  const last = rows.length > options.limit ? items.at(-1) : undefined;
  return { items, nextCursor: last ? String(last.productId) : null, lowStockCount: countRow?.lowStockCount ?? 0 };
}

export async function loadReorderFormData(query: Query, orgId: string, requestedSupplierId?: number) {
  const settings = await getSettings(query, orgId);
  const locations = await query<{ locationId: number; code: string; name: string }>(
    "SELECT location_id AS \"locationId\", code, name FROM locations WHERE org_id = $1 ORDER BY location_id ASC",
    [orgId],
  );
  const suppliers = await query<z.infer<typeof reorderSupplierSchema>>(
    `SELECT supplier_id AS "supplierId", name, lead_time_days AS "leadTimeDays"
     FROM suppliers WHERE org_id = $1 ORDER BY supplier_id ASC`,
    [orgId],
  );
  const selectedSupplierId = requestedSupplierId !== undefined && suppliers.some((s) => s.supplierId === requestedSupplierId)
    ? requestedSupplierId
    : (suppliers[0]?.supplierId ?? null);

  const products = selectedSupplierId === null
    ? []
    : await query<z.infer<typeof reorderProductSchema>>(
        `WITH supplier_items AS (
           SELECT sp.product_id, sp.unit_cost, sp.min_order_qty, sp.preferred,
                  p.sku, p.name AS product_name, p.reorder_point, p.reorder_quantity
           FROM supplier_prices AS sp
           JOIN products AS p ON p.org_id = sp.org_id AND p.product_id = sp.product_id
           WHERE sp.org_id = $1 AND sp.supplier_id = $2
         ),
         on_hand AS (
           SELECT sm.product_id, COALESCE(SUM(sm.quantity_delta), 0)::integer AS qty
           FROM stock_movements AS sm
           WHERE sm.org_id = $1 AND sm.product_id IN (SELECT product_id FROM supplier_items)
           GROUP BY sm.product_id
         ),
         on_order AS (
           SELECT pol.product_id, COALESCE(SUM(pol.quantity), 0)::integer AS qty
           FROM purchase_orders AS po
           JOIN purchase_order_lines AS pol ON pol.org_id = po.org_id AND pol.po_id = po.po_id
           WHERE po.org_id = $1
             AND po.status IN ('submitted', 'approved')
             AND pol.product_id IN (SELECT product_id FROM supplier_items)
           GROUP BY pol.product_id
         )
         SELECT si.product_id AS "productId", si.sku, si.product_name AS "productName",
                si.unit_cost::float8 AS "unitCost", si.min_order_qty AS "minOrderQty", si.preferred,
                COALESCE(oh.qty, 0)::integer AS "onHand",
                COALESCE(oo.qty, 0)::integer AS "onOrder",
                si.reorder_point AS "reorderPoint", si.reorder_quantity AS "reorderQuantity",
                (COALESCE(oh.qty, 0) <= CEIL(si.reorder_point * (100 + $3) / 100.0)) AS "isLowStock"
         FROM supplier_items AS si
         LEFT JOIN on_hand AS oh ON oh.product_id = si.product_id
         LEFT JOIN on_order AS oo ON oo.product_id = si.product_id
         ORDER BY "isLowStock" DESC, si.product_id ASC
         LIMIT 100`,
        [orgId, selectedSupplierId, settings.lowStockBufferPercent],
      );

  return { locations, suppliers, selectedSupplierId, products };
}

export async function getProductDetail(query: Query, orgId: string, lookup: { productId?: number; sku?: string }) {
  const [product] = await query<{
    productId: number; sku: string; name: string; category: string; unit: string; reorderPoint: number; reorderQuantity: number;
  }>(
    `SELECT product_id AS "productId", sku, name, category, unit,
            reorder_point AS "reorderPoint", reorder_quantity AS "reorderQuantity"
     FROM products
     WHERE org_id = $1
       AND (($2::integer IS NOT NULL AND product_id = $2) OR ($3::text IS NOT NULL AND lower(sku) = lower($3)))
     LIMIT 1`,
    [orgId, lookup.productId ?? null, lookup.sku ?? null],
  );
  if (!product) return null;

  const byLocation = await query<z.infer<typeof locationStockSchema>>(
    `SELECT l.location_id AS "locationId", l.code, l.name,
            COALESCE(SUM(sm.quantity_delta), 0)::integer AS "onHand"
     FROM locations AS l
     LEFT JOIN stock_movements AS sm
       ON sm.org_id = l.org_id AND sm.location_id = l.location_id AND sm.product_id = $2
     WHERE l.org_id = $1
     GROUP BY l.location_id, l.code, l.name
     ORDER BY l.location_id ASC`,
    [orgId, product.productId],
  );

  const suppliers = await query<z.infer<typeof supplierPriceSchema>>(
    `SELECT sp.supplier_id AS "supplierId", s.name AS "supplierName", s.lead_time_days AS "leadTimeDays",
            sp.unit_cost::float8 AS "unitCost", sp.min_order_qty AS "minOrderQty", sp.preferred
     FROM supplier_prices AS sp
     JOIN suppliers AS s ON s.org_id = sp.org_id AND s.supplier_id = sp.supplier_id
     WHERE sp.org_id = $1 AND sp.product_id = $2
     ORDER BY sp.preferred DESC, sp.unit_cost ASC`,
    [orgId, product.productId],
  );

  const rawMovements = await query<{
    movementId: string; productId: number; locationId: number; locationCode: string; quantityDelta: number;
    reason: string; referenceType: string | null; referenceId: string | null; note: string | null;
    createdBy: string; createdAt: Date | string;
  }>(
    `SELECT sm.movement_id::text AS "movementId", sm.product_id AS "productId", sm.location_id AS "locationId",
            l.code AS "locationCode", sm.quantity_delta AS "quantityDelta", sm.reason,
            sm.reference_type AS "referenceType", sm.reference_id AS "referenceId", sm.note,
            sm.created_by AS "createdBy", sm.created_at AS "createdAt"
     FROM stock_movements AS sm
     JOIN locations AS l ON l.org_id = sm.org_id AND l.location_id = sm.location_id
     WHERE sm.org_id = $1 AND sm.product_id = $2
     ORDER BY sm.created_at DESC, sm.movement_id DESC
     LIMIT 10`,
    [orgId, product.productId],
  );

  const [onOrderRow] = await query<{ onOrder: number }>(
    `SELECT COALESCE(SUM(pol.quantity), 0)::integer AS "onOrder"
     FROM purchase_orders AS po
     JOIN purchase_order_lines AS pol ON pol.org_id = po.org_id AND pol.po_id = po.po_id
     WHERE po.org_id = $1 AND po.status IN ('submitted', 'approved') AND pol.product_id = $2`,
    [orgId, product.productId],
  );

  const recentMovements = rawMovements.map((m) => ({
    ...m,
    movementId: Number(m.movementId),
    createdAt: (m.createdAt instanceof Date ? m.createdAt : new Date(m.createdAt)).toISOString(),
  }));
  const onHandTotal = byLocation.reduce((sum, loc) => sum + loc.onHand, 0);
  return { product, onHandTotal, onOrder: onOrderRow?.onOrder ?? 0, byLocation, suppliers, recentMovements };
}

export async function insertStockMovement(
  query: Query,
  orgId: string,
  userId: string,
  input: { productId: number; locationId?: number; quantityDelta: number; reason: MovementReason; note?: string },
) {
  const [product] = await query<{ sku: string; name: string }>(
    "SELECT sku, name FROM products WHERE org_id = $1 AND product_id = $2",
    [orgId, input.productId],
  );
  if (!product) throw new ToolError(`Product ${input.productId} was not found. Use list_stock to find a valid productId.`);

  const [location] = input.locationId !== undefined
    ? await query<{ locationId: number; code: string }>(
        "SELECT location_id AS \"locationId\", code FROM locations WHERE org_id = $1 AND location_id = $2",
        [orgId, input.locationId],
      )
    : await query<{ locationId: number; code: string }>(
        "SELECT location_id AS \"locationId\", code FROM locations WHERE org_id = $1 ORDER BY location_id ASC LIMIT 1",
        [orgId],
      );
  if (!location) throw new ToolError("Location was not found for this company.");

  let inserted: { movementId: string; createdAt: Date | string };
  try {
    [inserted] = await query<{ movementId: string; createdAt: Date | string }>(
      `INSERT INTO stock_movements (org_id, product_id, location_id, quantity_delta, reason, note, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       RETURNING movement_id::text AS "movementId", created_at AS "createdAt"`,
      [orgId, input.productId, location.locationId, input.quantityDelta, input.reason, input.note ?? null, userId],
    );
  } catch (error) {
    const code = typeof error === "object" && error !== null && "code" in error ? String(error.code) : "";
    if (code === "23514") {
      throw new ToolError(`Insufficient stock: moving ${input.quantityDelta} unit(s) of ${product.sku} at ${location.code} would take stock below zero.`);
    }
    throw error;
  }

  const [totals] = await query<{ atLocation: number; total: number }>(
    `SELECT COALESCE(SUM(quantity_delta) FILTER (WHERE location_id = $3), 0)::integer AS "atLocation",
            COALESCE(SUM(quantity_delta), 0)::integer AS total
     FROM stock_movements WHERE org_id = $1 AND product_id = $2`,
    [orgId, input.productId, location.locationId],
  );

  return {
    product,
    movement: {
      movementId: Number(inserted.movementId),
      productId: input.productId,
      locationId: location.locationId,
      locationCode: location.code,
      quantityDelta: input.quantityDelta,
      reason: input.reason,
      referenceType: null,
      referenceId: null,
      note: input.note ?? null,
      createdBy: userId,
      createdAt: (inserted.createdAt instanceof Date ? inserted.createdAt : new Date(inserted.createdAt)).toISOString(),
    },
    onHandAtLocation: totals.atLocation,
    onHandTotal: totals.total,
  };
}

export async function listSuppliersWithPrices(query: Query, orgId: string, options: { search?: string; productId?: number }) {
  const searchPattern = options.search ? escapeLike(options.search) : null;
  const suppliers = await query<{
    supplierId: number; name: string; contactEmail: string; leadTimeDays: number; paymentTerms: string;
  }>(
    `SELECT s.supplier_id AS "supplierId", s.name, s.contact_email AS "contactEmail",
            s.lead_time_days AS "leadTimeDays", s.payment_terms AS "paymentTerms"
     FROM suppliers AS s
     WHERE s.org_id = $1
       AND ($2::text IS NULL OR s.name ILIKE $2 ESCAPE '\\' OR s.contact_email ILIKE $2 ESCAPE '\\')
       AND ($3::integer IS NULL OR EXISTS (
         SELECT 1 FROM supplier_prices AS sp WHERE sp.org_id = s.org_id AND sp.supplier_id = s.supplier_id AND sp.product_id = $3
       ))
     ORDER BY s.supplier_id ASC`,
    [orgId, searchPattern, options.productId ?? null],
  );
  if (!suppliers.length) return [];

  const prices = await query<{
    supplierId: number; productId: number; sku: string; productName: string; unitCost: number; minOrderQty: number; preferred: boolean;
  }>(
    `SELECT sp.supplier_id AS "supplierId", sp.product_id AS "productId", p.sku, p.name AS "productName",
            sp.unit_cost::float8 AS "unitCost", sp.min_order_qty AS "minOrderQty", sp.preferred
     FROM supplier_prices AS sp
     JOIN products AS p ON p.org_id = sp.org_id AND p.product_id = sp.product_id
     WHERE sp.org_id = $1 AND sp.supplier_id = ANY($2::integer[])
       AND ($3::integer IS NULL OR sp.product_id = $3)
     ORDER BY p.product_id ASC`,
    [orgId, suppliers.map((s) => s.supplierId), options.productId ?? null],
  );
  const bySupplier = new Map<number, typeof prices>();
  for (const row of prices) {
    const list = bySupplier.get(row.supplierId) ?? [];
    list.push(row);
    bySupplier.set(row.supplierId, list);
  }
  return suppliers.map((supplier) => ({
    ...supplier,
    products: (bySupplier.get(supplier.supplierId) ?? []).map(({ supplierId: _id, ...rest }) => rest),
  }));
}

export async function readInventoryKpis(query: Query, orgId: string, metrics: readonly KpiMetric[]): Promise<KpiCard[]> {
  const settings = await getSettings(query, orgId);
  const [stockRow] = await query<{ totalSkus: number; lowStockSkus: number; stockValue: number }>(
    `WITH stock AS (
       SELECT p.product_id,
              COALESCE(SUM(sm.quantity_delta), 0)::integer AS on_hand,
              CEIL(p.reorder_point * (100 + $2) / 100.0)::integer AS threshold,
              COALESCE(
                (SELECT sp.unit_cost FROM supplier_prices AS sp WHERE sp.org_id = p.org_id AND sp.product_id = p.product_id ORDER BY sp.preferred DESC, sp.unit_cost ASC LIMIT 1),
                0
              ) AS unit_cost
       FROM products AS p
       LEFT JOIN stock_movements AS sm ON sm.org_id = p.org_id AND sm.product_id = p.product_id
       WHERE p.org_id = $1
       GROUP BY p.product_id, p.org_id, p.reorder_point
     )
     SELECT count(*)::integer AS "totalSkus",
            count(*) FILTER (WHERE on_hand <= threshold)::integer AS "lowStockSkus",
            COALESCE(SUM(on_hand * unit_cost), 0)::float8 AS "stockValue"
     FROM stock`,
    [orgId, settings.lowStockBufferPercent],
  );
  const [poRow] = await query<{ openPos: number; pendingApprovalPos: number }>(
    `SELECT count(*) FILTER (WHERE status IN ('submitted', 'approved'))::integer AS "openPos",
            count(*) FILTER (WHERE status = 'submitted')::integer AS "pendingApprovalPos"
     FROM purchase_orders WHERE org_id = $1`,
    [orgId],
  );
  const catalog: Record<KpiMetric, Omit<KpiCard, "metric">> = {
    total_skus: { label: "Total SKUs", value: stockRow?.totalSkus ?? 0, format: "integer" },
    low_stock_skus: { label: "Low-stock SKUs", value: stockRow?.lowStockSkus ?? 0, format: "integer" },
    stock_value: { label: `Stock value (${settings.currency})`, value: Math.round((stockRow?.stockValue ?? 0) * 100) / 100, format: "money" },
    open_pos: { label: "Open POs", value: poRow?.openPos ?? 0, format: "integer" },
    pending_approval_pos: { label: "Pending approval", value: poRow?.pendingApprovalPos ?? 0, format: "integer" },
  };
  return metrics.map((metric) => ({ metric, ...catalog[metric] }));
}

export async function readStockByCategory(query: Query, orgId: string): Promise<CategoryRow[]> {
  return query<CategoryRow>(
    `WITH stock AS (
       SELECT p.category,
              p.product_id,
              COALESCE(SUM(sm.quantity_delta), 0)::integer AS on_hand,
              COALESCE(
                (SELECT sp.unit_cost FROM supplier_prices AS sp WHERE sp.org_id = p.org_id AND sp.product_id = p.product_id ORDER BY sp.preferred DESC, sp.unit_cost ASC LIMIT 1),
                0
              ) AS unit_cost
       FROM products AS p
       LEFT JOIN stock_movements AS sm ON sm.org_id = p.org_id AND sm.product_id = p.product_id
       WHERE p.org_id = $1
       GROUP BY p.category, p.product_id, p.org_id
     )
     SELECT category AS name,
            count(*)::integer AS skus,
            COALESCE(SUM(on_hand), 0)::integer AS units,
            ROUND(COALESCE(SUM(on_hand * unit_cost), 0), 2)::float8 AS value
     FROM stock
     GROUP BY category
     ORDER BY value DESC, name ASC`,
    [orgId],
  );
}
