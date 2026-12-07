import { env } from "cloudflare:workers";
import { createMcpHandler } from "agents/mcp/server";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import { copyDemo } from "../scripts/copy-demo";
import { questions, spreadsheetQuestions } from "../src/questions";
import { createServer } from "../src/server";
import { callTool, mcpRequest } from "./mcp-http";
import { connect } from "./oauth";
import type { Person } from "./oauth";
import { sql, urls } from "./sql";

let ada: Person; // Her company holds its own copy of the demo data.
let ben: Person; // His company has no sales.

const ask = async (person: Person, question: string) => (await callTool(person, "answer_business_question", { question })).structuredContent.rows;

beforeAll(async () => {
  ada = await connect("Ada");
  ben = await connect("Ben");
  await copyDemo(urls.owner, ada.orgId);
});
afterEach(() => vi.restoreAllMocks());

it("answers all ten questions, and gives a company without sales nothing", async () => {
  expect(Object.keys(questions)).toHaveLength(10);
  for (const question of Object.keys(questions)) {
    expect((await ask(ada, question)).length, question).toBeGreaterThan(0);
    expect(await ask(ben, question), question).toEqual([]);
  }
});

it("adds up to the revenue counted independently from the order lines", async () => {
  const [{ total }] = await sql("SELECT sum(quantity * unit_price)::float8 AS total FROM order_items WHERE org_id = $1", [ada.orgId]);
  const months = await ask(ada, "monthly_revenue");
  expect(months).toHaveLength(12);
  for (const rows of [months, await ask(ada, "revenue_by_category"), await ask(ada, "revenue_by_city")]) {
    expect(rows.reduce((sum: number, { revenue }: { revenue: number }) => sum + revenue, 0)).toBeCloseTo(total, 1);
  }
});

it("keeps old orders at their old price", async () => {
  expect(await ask(ada, "price_changes")).toEqual([
    { product: "Olive oil 500 ml", lowest_price: 7.4, highest_price: 8.14, price_today: 8.14 },
    { product: "Sunflower oil 1 L", lowest_price: 3.2, highest_price: 3.52, price_today: 3.52 },
  ]);
});

it("shows why the spreadsheet disagrees: two cities, several products in one cell, a product that can vanish", async () => {
  for (const question of Object.keys(spreadsheetQuestions)) {
    const { spreadsheet, normalized, anomalies } = (await callTool(ada, "compare_designs", { question })).structuredContent;
    expect(spreadsheet).not.toEqual(normalized);
    expect(anomalies).toEqual({
      severalValuesInOneCell: [{ order_no: 1241, cell: "Basmati rice 5 kg; Sunflower oil 1 L" }, { order_no: 1242, cell: "Black tea 250 g; Mango juice 1 L; Sea salt 800 g" }],
      customersWithSeveralCities: [{ customer: "Harbor Foods", cities: "Hyderabad, Karachi" }],
      productsLostWithOneOrder: [{ product: "Saffron 1 g", only_order: 1243 }],
    });
  }
  expect(await sql("SELECT city FROM customers WHERE org_id = $1 AND name = 'Harbor Foods'", [ada.orgId])).toEqual([{ city: "Hyderabad" }]);
});

it("loses no line when the spreadsheet is normalized", async () => {
  const [counts] = await sql(`SELECT (SELECT sum(array_length(string_to_array(product_name, '; '), 1)) FROM staging.flat_sales WHERE org_id = 'demo')::integer AS cells,
    (SELECT count(*) FROM order_items WHERE org_id = 'demo')::integer AS items`);
  expect(counts.items).toBe(counts.cells);
});

it("describes the real tables and keys, with the company in every key and no data", async () => {
  const { tables } = (await callTool(ben, "describe_schema")).structuredContent;
  expect(tables.map(({ name }: { name: string }) => name)).toEqual(["public.categories", "public.customers", "public.order_items", "public.orders", "public.products", "staging.flat_sales"]);
  for (const { name, keys } of tables) {
    for (const key of keys.filter((text: string) => !text.startsWith("CHECK"))) expect(key, name).toMatch(/^(PRIMARY KEY|UNIQUE|FOREIGN KEY) \(org_id, /);
  }
  expect(JSON.stringify(tables)).not.toContain("Harbor");
});

it("can't link a row to another company's row", async () => {
  await expect(sql("INSERT INTO orders (org_id, order_id, order_date, customer_id) VALUES ($1, 1, '2026-12-01', 1)", [ben.orgId])).rejects.toThrow("foreign key");
});

it("refuses SQL, unknown questions and a company passed as an argument", async () => {
  for (const args of [{ question: "SELECT 1" }, { question: "top_products", org_id: ada.orgId }, {}]) {
    expect((await callTool(ben, "answer_business_question", args)).isError).toBe(true);
  }
});

it("hides connection details when the database can't be reached", async () => {
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  const broken = { AUTH_DB: env.AUTH_DB, HYPERDRIVE: { connectionString: "postgres://secret-user:secret-password@127.0.0.1:1/none" } };
  const response = await createMcpHandler(() => createServer(broken, { ...ada, role: "admin" }), { route: "/mcp" })
    .fetch(mcpRequest(ada, "tools/call", { name: "describe_schema", arguments: {} }));
  const result = await response.text() + JSON.stringify(log.mock.calls);
  expect(result).toContain("Try again shortly");
  expect(result).not.toMatch(/secret|127\.0\.0\.1/);
});

it("returns the newest 25 months oldest first, while totalRevenue covers every month", async () => {
  const cal = await connect("Cal");
  await sql("INSERT INTO customers (org_id, customer_id, name, email, city) VALUES ($1, 1, 'North Mart', 'north@example.com', 'Karachi')", [cal.orgId]);
  await sql("INSERT INTO categories (org_id, category_id, name) VALUES ($1, 1, 'Pantry')", [cal.orgId]);
  await sql("INSERT INTO products (org_id, product_id, name, category_id, price) VALUES ($1, 1, 'Tea', 1, 10)", [cal.orgId]);
  await sql(`INSERT INTO orders (org_id, order_id, order_date, customer_id)
    SELECT $1, n, (DATE '2024-01-15' + make_interval(months => n - 1))::date, 1 FROM generate_series(1, 30) AS n`, [cal.orgId]);
  await sql(`INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price)
    SELECT $1, n, 1, 1, 10 FROM generate_series(1, 30) AS n`, [cal.orgId]);

  const { totalRevenue, rows } = (await callTool(cal, "get_sales_summary", { groupBy: "month" })).structuredContent;
  const expected = Array.from({ length: 25 }, (_, i) => `${2024 + Math.floor((i + 5) / 12)}-${String(((i + 5) % 12) + 1).padStart(2, "0")}`);
  expect(rows.map(({ name }: { name: string }) => name)).toEqual(expected);
  expect(totalRevenue).toBe(300);
});
