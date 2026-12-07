import { z } from "zod";
import type { Query } from "./database";
import { recordOrderEvents } from "./events";

export const idSchema = z.int().min(1).max(2_147_483_647);
export const maxOrderItems = 20;
export const maxItemQuantity = 10_000;
export const orderInput = z.strictObject({
  customerId: idSchema.describe("From list_catalog"),
  items: z.array(z.strictObject({ productId: idSchema.describe("From list_catalog"), quantity: z.int().min(1).max(maxItemQuantity) })).min(1).max(maxOrderItems)
    .refine((items) => new Set(items.map(({ productId }) => productId)).size === items.length, "List each product once."),
});
export type OrderInput = z.infer<typeof orderInput>;

export const orderSchema = z.strictObject({
  orderId: z.number(), orderDate: z.string(), customer: z.string(), total: z.number(), cancelled: z.boolean(),
  items: z.array(z.strictObject({ product: z.string(), quantity: z.number(), unitPrice: z.number() })),
});
export type Order = z.infer<typeof orderSchema>;

export async function readOrder(query: Query, orgId: string, orderId: number): Promise<Order | undefined> {
  const [order] = await query<Order>(`SELECT order_id AS "orderId", order_date::text AS "orderDate", customers.name AS customer,
      round(sum(quantity * unit_price), 2)::float8 AS total, (orders.cancelled_at IS NOT NULL) AS cancelled,
      json_agg(json_build_object('product', products.name, 'quantity', quantity, 'unitPrice', unit_price) ORDER BY products.name) AS items
    FROM orders JOIN customers USING (org_id, customer_id) JOIN order_items USING (org_id, order_id) JOIN products USING (org_id, product_id)
    WHERE org_id = $1 AND order_id = $2 GROUP BY order_id, order_date, customers.name, orders.cancelled_at`, [orgId, orderId]);
  return order;
}

// Marks one order cancelled inside a tenant transaction. Locks the row so simultaneous calls cannot both succeed.
export async function cancelOrder(query: Query, orgId: string, orderId: number): Promise<"cancelled" | "already_cancelled" | "not_found"> {
  const [existing] = await query<{ cancelled_at: Date | string | null }>(
    "SELECT cancelled_at FROM orders WHERE org_id = $1 AND order_id = $2 FOR UPDATE",
    [orgId, orderId],
  );
  if (!existing) return "not_found";
  if (existing.cancelled_at !== null) return "already_cancelled";
  await query(
    "UPDATE orders SET cancelled_at = now() WHERE org_id = $1 AND order_id = $2 AND cancelled_at IS NULL",
    [orgId, orderId],
  );
  return "cancelled";
}

// Must run inside a tenant transaction, so a refused order leaves nothing behind.
export async function insertOrder(
  query: Query,
  orgId: string,
  { customerId, items }: OrderInput,
  requestId?: string,
  orderDate?: string,
): Promise<{ order: Order; eventPositions: number[] } | { missing: string }> {
  // Orders are numbered per company. The lock makes two simultaneous orders take turns.
  await query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`orders:${orgId}`]);
  if (requestId) {
    // A retried or simultaneous draft submit reuses the same requestId and gets the saved order back.
    const [existing] = await query<{ order_id: number }>(
      "SELECT order_id FROM orders WHERE org_id = $1 AND request_id = $2",
      [orgId, requestId],
    );
    if (existing) return { order: (await readOrder(query, orgId, existing.order_id))!, eventPositions: [] };
  }
  const [created] = await query<{ order_id: number }>(`INSERT INTO orders (org_id, order_id, order_date, customer_id, request_id)
    SELECT org_id, (SELECT coalesce(max(order_id), 1000) + 1 FROM orders WHERE org_id = $1), coalesce($4::date, current_date), customer_id, $3
    FROM customers WHERE org_id = $1 AND customer_id = $2 RETURNING order_id`, [orgId, customerId, requestId ?? null, orderDate ?? null]);
  if (!created) return { missing: `customer ${customerId}` };
  const found = await query<{ product_id: number }>(`INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price)
    SELECT org_id, $2, product_id, item.quantity, price
    FROM products JOIN unnest($3::integer[], $4::integer[]) AS item (product_id, quantity) USING (product_id)
    WHERE org_id = $1 RETURNING product_id`,
  [orgId, created.order_id, items.map(({ productId }) => productId), items.map(({ quantity }) => quantity)]);
  const missing = items.filter(({ productId }) => !found.some((row) => row.product_id === productId));
  if (missing.length) return { missing: `product ${missing.map(({ productId }) => productId).join(", ")}` };
  const order = (await readOrder(query, orgId, created.order_id))!;
  const eventPositions = await recordOrderEvents(query, orgId, order);
  return { order, eventPositions };
}
