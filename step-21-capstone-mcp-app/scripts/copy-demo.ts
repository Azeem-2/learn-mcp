// Copies one of the two seeded demo datasets into a real company's org_id.
// Runs through forTenant so it works cleanly even under FORCE ROW LEVEL SECURITY without BYPASSRLS.
// Run with: npm run db:copy-demo -- <orgId> [stockroom-northwind|stockroom-harbor]
import { forTenant } from "../src/database.ts";

export const demoCompanies = ["stockroom-northwind", "stockroom-harbor"] as const;
export type DemoCompany = (typeof demoCompanies)[number];

export async function copyDemo(
  connectionString: string,
  targetOrgId: string,
  sourceOrgId: DemoCompany = "stockroom-northwind",
) {
  if (!targetOrgId || targetOrgId === sourceOrgId) {
    throw new Error("Provide a target company org_id different from the demo template.");
  }

  const demo = await forTenant(connectionString, { orgId: sourceOrgId }, async (query) => ({
    locations: await query<{ location_id: number; code: string; name: string }>(
      "SELECT location_id, code, name FROM locations WHERE org_id = $1 ORDER BY location_id",
      [sourceOrgId],
    ),
    products: await query<{ product_id: number; sku: string; name: string; category: string; unit: string; reorder_point: number; reorder_quantity: number }>(
      "SELECT product_id, sku, name, category, unit, reorder_point, reorder_quantity FROM products WHERE org_id = $1 ORDER BY product_id",
      [sourceOrgId],
    ),
    suppliers: await query<{ supplier_id: number; name: string; contact_email: string; lead_time_days: number; payment_terms: string }>(
      "SELECT supplier_id, name, contact_email, lead_time_days, payment_terms FROM suppliers WHERE org_id = $1 ORDER BY supplier_id",
      [sourceOrgId],
    ),
    prices: await query<{ supplier_id: number; product_id: number; unit_cost: string; min_order_qty: number; preferred: boolean }>(
      "SELECT supplier_id, product_id, unit_cost, min_order_qty, preferred FROM supplier_prices WHERE org_id = $1",
      [sourceOrgId],
    ),
    movements: await query<{ product_id: number; location_id: number; quantity_delta: number; reason: string; reference_type: string | null; reference_id: string | null; note: string | null; created_by: string; created_at: Date }>(
      "SELECT product_id, location_id, quantity_delta, reason, reference_type, reference_id, note, created_by, created_at FROM stock_movements WHERE org_id = $1 ORDER BY movement_id ASC",
      [sourceOrgId],
    ),
    orders: await query<{ po_id: number; supplier_id: number; location_id: number; status: string; notes: string | null; submitted_by: string; submitted_at: Date; approved_by: string | null; approved_at: Date | null; received_by: string | null; received_at: Date | null; cancelled_by: string | null; cancelled_at: Date | null }>(
      "SELECT po_id, supplier_id, location_id, status, notes, submitted_by, submitted_at, approved_by, approved_at, received_by, received_at, cancelled_by, cancelled_at FROM purchase_orders WHERE org_id = $1 ORDER BY po_id",
      [sourceOrgId],
    ),
    lines: await query<{ po_id: number; product_id: number; quantity: number; unit_cost: string }>(
      "SELECT po_id, product_id, quantity, unit_cost FROM purchase_order_lines WHERE org_id = $1",
      [sourceOrgId],
    ),
    settings: await query<{ currency: string; low_stock_buffer_percent: number; default_lead_time_days: number }>(
      "SELECT currency, low_stock_buffer_percent, default_lead_time_days FROM company_settings WHERE org_id = $1",
      [sourceOrgId],
    ),
    playbooks: await query<{ reorder_rules: string[]; approvers: string[]; order_window: string | null }>(
      "SELECT reorder_rules, approvers, order_window FROM company_playbooks WHERE org_id = $1",
      [sourceOrgId],
    ),
  }));

  await forTenant(connectionString, { orgId: targetOrgId }, async (query) => {
    const existing = await query<{ n: number }>("SELECT count(*)::integer AS n FROM products WHERE org_id = $1", [targetOrgId]);
    if ((existing[0]?.n ?? 0) > 0) return;

    for (const r of demo.locations) {
      await query("INSERT INTO locations (org_id, location_id, code, name) VALUES ($1, $2, $3, $4)", [targetOrgId, r.location_id, r.code, r.name]);
    }
    for (const r of demo.products) {
      await query(
        "INSERT INTO products (org_id, product_id, sku, name, category, unit, reorder_point, reorder_quantity) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)",
        [targetOrgId, r.product_id, r.sku, r.name, r.category, r.unit, r.reorder_point, r.reorder_quantity],
      );
    }
    for (const r of demo.suppliers) {
      await query(
        "INSERT INTO suppliers (org_id, supplier_id, name, contact_email, lead_time_days, payment_terms) VALUES ($1, $2, $3, $4, $5, $6)",
        [targetOrgId, r.supplier_id, r.name, r.contact_email, r.lead_time_days, r.payment_terms],
      );
    }
    for (const r of demo.prices) {
      await query(
        "INSERT INTO supplier_prices (org_id, supplier_id, product_id, unit_cost, min_order_qty, preferred) VALUES ($1, $2, $3, $4, $5, $6)",
        [targetOrgId, r.supplier_id, r.product_id, r.unit_cost, r.min_order_qty, r.preferred],
      );
    }
    for (const r of demo.movements) {
      await query(
        "INSERT INTO stock_movements (org_id, product_id, location_id, quantity_delta, reason, reference_type, reference_id, note, created_by, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)",
        [targetOrgId, r.product_id, r.location_id, r.quantity_delta, r.reason, r.reference_type, r.reference_id, r.note, r.created_by, r.created_at],
      );
    }
    for (const r of demo.orders) {
      await query(
        "INSERT INTO purchase_orders (org_id, po_id, supplier_id, location_id, status, notes, submitted_by, submitted_at, approved_by, approved_at, received_by, received_at, cancelled_by, cancelled_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)",
        [targetOrgId, r.po_id, r.supplier_id, r.location_id, r.status, r.notes, r.submitted_by, r.submitted_at, r.approved_by, r.approved_at, r.received_by, r.received_at, r.cancelled_by, r.cancelled_at],
      );
    }
    for (const r of demo.lines) {
      await query(
        "INSERT INTO purchase_order_lines (org_id, po_id, product_id, quantity, unit_cost) VALUES ($1, $2, $3, $4, $5)",
        [targetOrgId, r.po_id, r.product_id, r.quantity, r.unit_cost],
      );
    }
    for (const r of demo.settings) {
      await query(
        "INSERT INTO company_settings (org_id, currency, low_stock_buffer_percent, default_lead_time_days) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING",
        [targetOrgId, r.currency, r.low_stock_buffer_percent, r.default_lead_time_days],
      );
    }
    for (const r of demo.playbooks) {
      await query(
        "INSERT INTO company_playbooks (org_id, reorder_rules, approvers, order_window) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING",
        [targetOrgId, r.reorder_rules, r.approvers, r.order_window],
      );
    }
  });
}

if (process.argv[1]?.endsWith("copy-demo.ts")) {
  const url = process.env.DATABASE_URL;
  const [targetOrgId, templateArg] = process.argv.slice(2);
  if (!url) throw new Error("Set DATABASE_URL in .env.");
  if (!targetOrgId) throw new Error("Usage: npm run db:copy-demo -- <orgId> [stockroom-northwind|stockroom-harbor]");
  const source: DemoCompany = templateArg === "stockroom-harbor" ? "stockroom-harbor" : "stockroom-northwind";
  await copyDemo(url, targetOrgId, source);
  console.log(`Copied ${source} seed data into company ${targetOrgId}.`);
}
