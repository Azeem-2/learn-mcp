import { beforeAll, expect, it } from "vitest";
import { copyDemo } from "../scripts/copy-demo";
import { callTool } from "./mcp-http";
import { connect } from "./oauth";
import type { Person } from "./oauth";
import { sql, urls } from "./sql";

let ada: Person;
let ben: Person;
beforeAll(async () => {
  [ada, ben] = [await connect("Ada"), await connect("Ben")];
  await copyDemo(urls.owner, ada.orgId);
});
const item = (productId: number, quantity = 1) => ({ productId, quantity });
const orderCount = async () => (await sql("SELECT count(*)::integer AS n FROM orders WHERE org_id = $1", [ada.orgId]))[0].n;

it("pages through every order once, newest first", async () => {
  const seen: { orderId: number; orderDate: string }[] = [];
  let cursor: string | undefined;
  do {
    const page = (await callTool(ada, "list_orders", { limit: 25, cursor })).structuredContent;
    seen.push(...page.orders);
    cursor = page.nextCursor ?? undefined;
  } while (cursor);
  expect(new Set(seen.map(({ orderId }) => orderId)).size).toBe(243);
  expect(seen).toHaveLength(243);
  expect(seen.map(({ orderDate }) => orderDate)).toEqual(seen.map(({ orderDate }) => orderDate).sort().reverse());
});

it("filters orders by date, customer and product", async () => {
  const { orders } = (await callTool(ada, "list_orders", { from: "2026-07-01", to: "2026-07-31", customer: "HARBOR", product: "oil", limit: 25 })).structuredContent;
  const expected = await sql(`SELECT DISTINCT order_id FROM order_items JOIN orders USING (org_id, order_id) JOIN products USING (org_id, product_id) JOIN customers USING (org_id, customer_id)
    WHERE org_id = $1 AND customers.name = 'Harbor Foods' AND products.name LIKE '%oil%' AND order_date BETWEEN '2026-07-01' AND '2026-07-31'`, [ada.orgId]);
  expect(orders.length).toBeGreaterThan(0);
  expect(orders.map(({ orderId }: { orderId: number }) => orderId).sort()).toEqual(expected.map(({ order_id }) => order_id).sort());
});

it("creates an order at today's price, and keeps it when the price changes", async () => {
  const { products } = (await callTool(ada, "list_catalog", { search: "olive" })).structuredContent;
  const { order } = (await callTool(ada, "create_order", { customerId: 1, items: [item(products[0].id, 3)] })).structuredContent;
  expect(order).toMatchObject({ total: 24.42, items: [{ product: "Olive oil 500 ml", quantity: 3, unitPrice: 8.14 }] });
  await sql("UPDATE products SET price = 99 WHERE org_id = $1 AND name = 'Olive oil 500 ml'", [ada.orgId]);
  expect((await callTool(ada, "get_order", { orderId: order.orderId })).structuredContent.order).toEqual(order);
});

it("leaves nothing behind when part of an order is wrong", async () => {
  const before = await orderCount();
  for (const [args, message] of [
    [{ customerId: 1, items: [item(1), item(999)] }, "product 999 was not found"],
    [{ customerId: 999, items: [item(1)] }, "customer 999 was not found"],
    [{ customerId: 1, items: [] }, "items"],
    [{ customerId: 1, items: [item(1), item(1)] }, "List each product once"],
    [{ customerId: 1, items: [item(1, 0)] }, "quantity"],
    [{ customerId: 1, items: [{ ...item(1), unitPrice: 0.01 }] }, "unitPrice"],
  ] as const) {
    const result = await callTool(ada, "create_order", args);
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain(message);
  }
  expect(await orderCount()).toBe(before);
});

it("answers the same for a missing order and another company's order", async () => {
  const answers = await Promise.all([callTool(ben, "get_order", { orderId: 1001 }), callTool(ada, "get_order", { orderId: 777 })]);
  expect(answers[0].content[0].text.replace("1001", "777")).toBe(answers[1].content[0].text);
});

it("gives simultaneous orders their own numbers", async () => {
  const results = await Promise.all(Array.from({ length: 8 }, () => callTool(ada, "create_order", { customerId: 2, items: [item(2)] })));
  expect(new Set(results.map(({ structuredContent }) => structuredContent.order.orderId)).size).toBe(8);
});

it("refuses dates and text that Postgres can't store, with a clear reason", async () => {
  for (const args of [{ from: "0000-01-01" }, { cursor: "0000-01-01:1" }, { customer: "a\0b" }]) {
    const { isError, content } = await callTool(ada, "list_orders", args);
    expect([isError, content[0].text.includes("Try again shortly")], JSON.stringify(args)).toEqual([true, false]);
  }
});

it("opens the order form with the company's catalog and creates no orders", async () => {
  const before = await orderCount();
  const reply = await callTool(ada, "open_order_form");
  expect(reply.isError).not.toBe(true);
  expect(reply.structuredContent.customers.length).toBeGreaterThan(0);
  expect(reply.structuredContent.products.length).toBeGreaterThan(0);
  expect(await orderCount()).toBe(before);
});
