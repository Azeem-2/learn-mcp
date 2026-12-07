import { z } from "zod";
import type { Query } from "./database";
import { ToolError } from "./tools/shared";

// Negative advisory-lock keys avoid colliding with prevent_negative_stock(), which locks positive product IDs.
const lockKeys = { locations: -1, suppliers: -2, products: -3 } as const;

export const savedLocationSchema = z.strictObject({
  locationId: z.int().min(1),
  code: z.string(),
  name: z.string(),
});
export type SavedLocation = z.infer<typeof savedLocationSchema>;

export const savedSupplierSchema = z.strictObject({
  supplierId: z.int().min(1),
  name: z.string(),
  contactEmail: z.string(),
  leadTimeDays: z.int().min(0),
  paymentTerms: z.string(),
});
export type SavedSupplier = z.infer<typeof savedSupplierSchema>;

export const savedProductPriceSchema = z.strictObject({
  supplierId: z.int().min(1),
  unitCost: z.number(),
  minOrderQty: z.int().min(1),
  preferred: z.boolean(),
});

export const savedProductSchema = z.strictObject({
  productId: z.int().min(1),
  sku: z.string(),
  name: z.string(),
  category: z.string(),
  unit: z.string(),
  reorderPoint: z.int().min(0),
  reorderQuantity: z.int().min(1),
  supplierPrices: z.array(savedProductPriceSchema),
});
export type SavedProduct = z.infer<typeof savedProductSchema>;

export type ProductPriceInput = {
  supplierId: number;
  unitCost: number;
  minOrderQty: number;
  preferred: boolean;
};

export async function saveLocation(
  query: Query,
  orgId: string,
  input: { code: string; name: string },
): Promise<{ location: SavedLocation; created: boolean }> {
  await query("SELECT pg_advisory_xact_lock(hashtext($1), $2)", [orgId, lockKeys.locations]);
  const [existing] = await query<{ locationId: number }>(
    "SELECT location_id AS \"locationId\" FROM locations WHERE org_id = $1 AND lower(code) = lower($2) LIMIT 1",
    [orgId, input.code],
  );
  if (existing) {
    const [location] = await query<SavedLocation>(
      `UPDATE locations SET code = $3, name = $4
       WHERE org_id = $1 AND location_id = $2
       RETURNING location_id AS "locationId", code, name`,
      [orgId, existing.locationId, input.code, input.name],
    );
    return { location, created: false };
  }
  const [location] = await query<SavedLocation>(
    `INSERT INTO locations (org_id, location_id, code, name)
     VALUES ($1, (SELECT COALESCE(MAX(location_id), 0) + 1 FROM locations WHERE org_id = $1), $2, $3)
     RETURNING location_id AS "locationId", code, name`,
    [orgId, input.code, input.name],
  );
  return { location, created: true };
}

export async function saveSupplier(
  query: Query,
  orgId: string,
  input: { name: string; contactEmail: string; leadTimeDays: number; paymentTerms?: string },
): Promise<{ supplier: SavedSupplier; created: boolean }> {
  await query("SELECT pg_advisory_xact_lock(hashtext($1), $2)", [orgId, lockKeys.suppliers]);
  const [existing] = await query<{ supplierId: number; paymentTerms: string }>(
    `SELECT supplier_id AS "supplierId", payment_terms AS "paymentTerms"
     FROM suppliers WHERE org_id = $1 AND lower(name) = lower($2) LIMIT 1`,
    [orgId, input.name],
  );
  if (existing) {
    const terms = input.paymentTerms ?? existing.paymentTerms;
    const [supplier] = await query<SavedSupplier>(
      `UPDATE suppliers
       SET name = $3, contact_email = $4, lead_time_days = $5, payment_terms = $6
       WHERE org_id = $1 AND supplier_id = $2
       RETURNING supplier_id AS "supplierId", name, contact_email AS "contactEmail",
                 lead_time_days AS "leadTimeDays", payment_terms AS "paymentTerms"`,
      [orgId, existing.supplierId, input.name, input.contactEmail, input.leadTimeDays, terms],
    );
    return { supplier, created: false };
  }
  const terms = input.paymentTerms ?? "Net 30";
  const [supplier] = await query<SavedSupplier>(
    `INSERT INTO suppliers (org_id, supplier_id, name, contact_email, lead_time_days, payment_terms)
     VALUES ($1, (SELECT COALESCE(MAX(supplier_id), 0) + 1 FROM suppliers WHERE org_id = $1), $2, $3, $4, $5)
     RETURNING supplier_id AS "supplierId", name, contact_email AS "contactEmail",
               lead_time_days AS "leadTimeDays", payment_terms AS "paymentTerms"`,
    [orgId, input.name, input.contactEmail, input.leadTimeDays, terms],
  );
  return { supplier, created: true };
}

export async function saveProduct(
  query: Query,
  orgId: string,
  input: {
    sku: string;
    name: string;
    category: string;
    unit?: string;
    reorderPoint: number;
    reorderQuantity: number;
    supplierPrices?: ProductPriceInput[];
  },
): Promise<{ product: SavedProduct; created: boolean }> {
  await query("SELECT pg_advisory_xact_lock(hashtext($1), $2)", [orgId, lockKeys.products]);

  const incomingPrices = input.supplierPrices ?? [];
  if (incomingPrices.length > 0) {
    const supplierIds = incomingPrices.map((p) => p.supplierId);
    const found = await query<{ supplierId: number }>(
      "SELECT supplier_id AS \"supplierId\" FROM suppliers WHERE org_id = $1 AND supplier_id = ANY($2::integer[])",
      [orgId, supplierIds],
    );
    const known = new Set(found.map((row) => row.supplierId));
    const missing = supplierIds.find((id) => !known.has(id));
    if (missing !== undefined) {
      throw new ToolError(`Supplier ${missing} was not found. Save the supplier first with save_supplier or check list_suppliers.`);
    }
  }

  const [existing] = await query<{ productId: number; unit: string }>(
    "SELECT product_id AS \"productId\", unit FROM products WHERE org_id = $1 AND lower(sku) = lower($2) LIMIT 1",
    [orgId, input.sku],
  );
  let row: Omit<SavedProduct, "supplierPrices">;
  let created: boolean;
  if (existing) {
    const unit = input.unit ?? existing.unit;
    [row] = await query<Omit<SavedProduct, "supplierPrices">>(
      `UPDATE products
       SET sku = $3, name = $4, category = $5, unit = $6, reorder_point = $7, reorder_quantity = $8
       WHERE org_id = $1 AND product_id = $2
       RETURNING product_id AS "productId", sku, name, category, unit,
                 reorder_point AS "reorderPoint", reorder_quantity AS "reorderQuantity"`,
      [orgId, existing.productId, input.sku, input.name, input.category, unit, input.reorderPoint, input.reorderQuantity],
    );
    created = false;
  } else {
    const unit = input.unit ?? "unit";
    [row] = await query<Omit<SavedProduct, "supplierPrices">>(
      `INSERT INTO products (org_id, product_id, sku, name, category, unit, reorder_point, reorder_quantity)
       VALUES ($1, (SELECT COALESCE(MAX(product_id), 0) + 1 FROM products WHERE org_id = $1), $2, $3, $4, $5, $6, $7)
       RETURNING product_id AS "productId", sku, name, category, unit,
                 reorder_point AS "reorderPoint", reorder_quantity AS "reorderQuantity"`,
      [orgId, input.sku, input.name, input.category, unit, input.reorderPoint, input.reorderQuantity],
    );
    created = true;
  }

  if (incomingPrices.length > 0) {
    // Clear any existing preferred supplier before setting a new one so the partial unique index never collides.
    if (incomingPrices.some((p) => p.preferred)) {
      await query(
        "UPDATE supplier_prices SET preferred = false WHERE org_id = $1 AND product_id = $2 AND preferred = true",
        [orgId, row.productId],
      );
    }
    for (const price of incomingPrices) {
      const unitCost = Math.round(price.unitCost * 100) / 100;
      await query(
        `INSERT INTO supplier_prices (org_id, supplier_id, product_id, unit_cost, min_order_qty, preferred)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (org_id, supplier_id, product_id) DO UPDATE
           SET unit_cost = EXCLUDED.unit_cost,
               min_order_qty = EXCLUDED.min_order_qty,
               preferred = EXCLUDED.preferred`,
        [orgId, price.supplierId, row.productId, unitCost, price.minOrderQty, price.preferred],
      );
    }
  }

  const supplierPrices = await query<z.infer<typeof savedProductPriceSchema>>(
    `SELECT supplier_id AS "supplierId", unit_cost::float8 AS "unitCost",
            min_order_qty AS "minOrderQty", preferred
     FROM supplier_prices
     WHERE org_id = $1 AND product_id = $2
     ORDER BY preferred DESC, supplier_id ASC`,
    [orgId, row.productId],
  );
  return { product: { ...row, supplierPrices }, created };
}
