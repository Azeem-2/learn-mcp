import { z } from "zod";
import {
  savedLocationSchema,
  savedProductSchema,
  savedSupplierSchema,
  saveLocation,
  saveProduct,
  saveSupplier,
} from "../catalog";
import { attempt, idSchema, plainText, quoteUntrusted, requireManager, untrustedSuccess } from "./shared";
import type { Register } from "./shared";

const catalogWrite = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const emailSchema = z.email().max(200).toLowerCase();

const supplierPriceInputSchema = z.strictObject({
  supplierId: idSchema.describe("Supplier ID from list_suppliers or save_supplier"),
  unitCost: z.number().finite().min(0.01).max(1_000_000).describe("Unit cost (at least 0.01)"),
  minOrderQty: z.int().min(1).max(100_000).default(1).describe("Supplier minimum order quantity"),
  preferred: z.boolean().default(false).describe("True for this product's preferred supplier (at most one)"),
});

export const registerCatalogTools: Register = (server, { tenant, inTenant }) => {
  const { orgId } = tenant;

  server.registerTool("save_location", {
    title: "Save warehouse location",
    description: "Create or update a warehouse location by its short code (for example MAIN or COLD) and return its locationId. Only company managers may use it. Does not change stock.",
    inputSchema: z.strictObject({
      code: plainText(32).describe("Short warehouse code (unique per company, matched case-insensitively)"),
      name: plainText(100).describe("Warehouse location name"),
    }),
    outputSchema: savedLocationSchema,
    annotations: catalogWrite,
  }, (input) => attempt("save_location", "Could not save the location right now. Try again shortly.", async () => {
    requireManager(tenant);
    const { location, created } = await inTenant((query) => saveLocation(query, orgId, input));
    const verb = created ? "Created" : "Updated";
    return untrustedSuccess(`${verb} location #${location.locationId} (${quoteUntrusted(location.code)} — ${quoteUntrusted(location.name)}).`, location);
  }));

  server.registerTool("save_supplier", {
    title: "Save supplier",
    description: "Create or update a supplier by name (contact email, lead time in days, and optional payment terms) and return its supplierId. Only company managers may use it. Does not change stock.",
    inputSchema: z.strictObject({
      name: plainText(120).describe("Supplier name (unique per company, matched case-insensitively)"),
      contactEmail: emailSchema.describe("Supplier order contact email"),
      leadTimeDays: z.int().min(0).max(365).describe("Expected delivery lead time in days"),
      paymentTerms: plainText(60).optional().describe("Payment terms, such as Net 30 (defaults to Net 30 on create)"),
    }),
    outputSchema: savedSupplierSchema,
    annotations: catalogWrite,
  }, (input) => attempt("save_supplier", "Could not save the supplier right now. Try again shortly.", async () => {
    requireManager(tenant);
    const { supplier, created } = await inTenant((query) => saveSupplier(query, orgId, input));
    const verb = created ? "Created" : "Updated";
    return untrustedSuccess(`${verb} supplier #${supplier.supplierId} (${quoteUntrusted(supplier.name)}).`, supplier);
  }));

  server.registerTool("save_product", {
    title: "Save product and supplier prices",
    description: "Create or update a product by SKU (with category, unit, reorder point, reorder quantity, and up to 10 supplier prices) and return its productId. Only company managers may use it. Does not change stock: record an opening count with record_stock_movement using reason 'adjustment'.",
    inputSchema: z.strictObject({
      sku: plainText(60).describe("Product SKU (unique per company, matched case-insensitively)"),
      name: plainText(120).describe("Product name"),
      category: plainText(80).describe("Product category"),
      unit: plainText(40).optional().describe("Unit of measure, such as bag, box, or unit (defaults to 'unit' on create)"),
      reorderPoint: z.int().min(0).max(1_000_000).describe("Reorder threshold quantity"),
      reorderQuantity: z.int().min(1).max(1_000_000).describe("Default reorder quantity (at least 1)"),
      supplierPrices: z.array(supplierPriceInputSchema).max(10)
        .refine((rows) => new Set(rows.map((r) => r.supplierId)).size === rows.length, "List each supplier once.")
        .refine((rows) => rows.filter((r) => r.preferred).length <= 1, "At most one supplier can be preferred.")
        .optional()
        .describe("Up to 10 supplier price entries (supplierId, unitCost, minOrderQty, preferred)"),
    }),
    outputSchema: savedProductSchema,
    annotations: catalogWrite,
  }, (input) => attempt("save_product", "Could not save the product right now. Try again shortly.", async () => {
    requireManager(tenant);
    const { product, created } = await inTenant((query) => saveProduct(query, orgId, input));
    const verb = created ? "Created" : "Updated";
    return untrustedSuccess(
      `${verb} product #${product.productId} (${quoteUntrusted(product.sku)} — ${quoteUntrusted(product.name)}) with ${product.supplierPrices.length} supplier price(s). Use record_stock_movement with reason "adjustment" to record an opening stock count.`,
      product,
    );
  }));
};
