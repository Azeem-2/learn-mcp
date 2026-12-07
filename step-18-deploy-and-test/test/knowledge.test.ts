import { env } from "cloudflare:workers";
import { beforeAll, expect, it } from "vitest";
import { embedProducts } from "../scripts/embed";
import { checked, embedderFor, testEmbed } from "../src/embeddings";
import { splitRules } from "../src/policies";
import { callConfirmedTool, callTool } from "./mcp-http";
import { connect } from "./oauth";
import type { Person } from "./oauth";
import { sql, urls } from "./sql";

let ada: Person;
beforeAll(async () => { ada = await connect("Ada"); });
const save = (text: string, name = "returns") => callConfirmedTool(ada, "add_policy_document", { name, text });
const search = async (question: string) => (await callTool(ada, "search_sales_policy", { question })).structuredContent;

it("cites the document and line, and abstains when nothing is close", async () => {
  await save("# Returns\n\n1. Unopened boxes may be returned within 30 days.\n2. Damaged jars need photos.");
  expect((await search("returned unopened boxes")).passages[0]).toMatchObject({ document: "returns", line: 3, text: "1. Unopened boxes may be returned within 30 days." });
  expect(await search("company holiday calendar")).toEqual({ abstained: true, passages: [] });
});

it("replaces a document's old rules", async () => {
  await save("Old refund rule: ninety days.");
  await save("New refund rule: seven days.");
  expect((await sql("SELECT content FROM policy_passages WHERE org_id = $1", [ada.orgId])).map(({ content }) => content)).toEqual(["New refund rule: seven days."]);
});

it("refuses documents that are empty, too long or badly named, and keeps the old version", async () => {
  await save("Keep this rule.");
  for (const [text, name] of [["# Only a heading", "returns"], ["rule\n".repeat(101), "returns"], ["x".repeat(1001), "returns"], ["x".repeat(20_001), "returns"], ["Fine", "../Returns"]]) {
    expect((await save(text, name)).isError).toBe(true);
  }
  expect((await search("keep this rule")).passages[0].text).toBe("Keep this rule.");
});

it("lets only admins change policies", async () => {
  await env.AUTH_DB.prepare("UPDATE member SET role = 'member' WHERE userId = ?").bind(ada.userId).run();
  expect((await save("Everything is free.")).content[0].text).toContain("403 Forbidden");
  await env.AUTH_DB.prepare("UPDATE member SET role = 'admin' WHERE userId = ?").bind(ada.userId).run();
});

it("fails loudly when the model returns the wrong number of dimensions", async () => {
  expect(() => checked([[1, 2, 3]], 1)).toThrow("1024");
  expect(() => checked([Array(1024).fill(0)], 2)).toThrow("2 embeddings");
  const wrong = { ...env, EMBEDDER: undefined, AI: { run: async () => ({ data: [Array(768).fill(0.1)] }) } } as unknown as Env;
  await expect(embedderFor(wrong)(["text"])).rejects.toThrow("1024");
});

it("splits a document into one passage per rule", () => {
  expect(splitRules("# Title\r\n\r\n1. One\r\n  2. Two  ")).toEqual([{ line: 3, content: "1. One" }, { line: 4, content: "2. Two" }]);
});

it("finds products by description meaning and reports when none are embedded yet", async () => {
  expect((await callTool(ada, "find_products", { need: "spicy curry seasoning" })).structuredContent).toEqual({ products: [] });
  await sql("INSERT INTO categories (org_id, category_id, name) VALUES ($1, 1, 'Spices')", [ada.orgId]);
  await sql(
    `INSERT INTO products (org_id, product_id, name, category_id, price, description) VALUES
      ($1, 1, 'Garam Masala', 1, 9.5, 'Warm aromatic spice blend for spicy curry dishes'),
      ($1, 2, 'Paper Towels', 1, 4.0, 'Absorbent kitchen cleanup rolls')`,
    [ada.orgId],
  );
  await embedProducts(urls.owner, ada.orgId, testEmbed);

  const found = (await callTool(ada, "find_products", { need: "aromatic spice blend for spicy curry" })).structuredContent.products as { name: string; similarity: number }[];
  expect(found[0].name).toBe("Garam Masala");
  expect(found[0].similarity).toBeGreaterThan(found[1].similarity);
});
