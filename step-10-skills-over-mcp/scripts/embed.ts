// Loads a folder of policies and the product descriptions for one company:
// npm run embed -- <company ID> standard [DATABASE_URL_ENTERPRISE]
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { forTenant } from "../src/database.ts";
import { checked, embeddingModel } from "../src/embeddings.ts";
import type { Embed } from "../src/embeddings.ts";
import { saveDocument, splitRules } from "../src/policies.ts";

const folder = path.join(import.meta.dirname, "../policies");

// Calls the same model as the server's AI binding, with an API token from .env.
export const workersAi: Embed = async (texts) => {
  const { CLOUDFLARE_AI_ACCOUNT_ID, WORKERS_AI_API_TOKEN } = process.env;
  if (!CLOUDFLARE_AI_ACCOUNT_ID || !WORKERS_AI_API_TOKEN) throw new Error("Set CLOUDFLARE_AI_ACCOUNT_ID and WORKERS_AI_API_TOKEN in .env.");
  const response = await fetch(`https://api.cloudflare.com/client/v4/accounts/${CLOUDFLARE_AI_ACCOUNT_ID}/ai/run/${embeddingModel}`, {
    method: "POST", headers: { authorization: `Bearer ${WORKERS_AI_API_TOKEN}` }, body: JSON.stringify({ text: texts }),
  });
  if (!response.ok) throw new Error(`Workers AI answered ${response.status}.`);
  const { result } = await response.json() as { result?: { data?: unknown } };
  return checked(result?.data, texts.length);
};

export async function loadPolicies(databaseUrl: string, orgId: string, set: string, embed: Embed) {
  for (const file of (await readdir(path.join(folder, set))).sort()) {
    const rules = splitRules(await readFile(path.join(folder, set, file), "utf8"));
    const embeddings = await embed(rules.map(({ content }) => content));
    await forTenant(databaseUrl, { orgId }, (query) => saveDocument(query, orgId, path.parse(file).name, rules, embeddings));
  }
}

export async function embedProducts(databaseUrl: string, orgId: string, embed: Embed) {
  await forTenant(databaseUrl, { orgId }, async (query) => {
    const products = await query<{ product_id: number; description: string }>("SELECT product_id, description FROM products WHERE org_id = $1 AND description IS NOT NULL", [orgId]);
    if (!products.length) return;
    const embeddings = await embed(products.map(({ description }) => description));
    await query(`UPDATE products SET description_embedding = item.embedding FROM unnest($2::integer[], $3::vector[]) AS item (product_id, embedding)
      WHERE org_id = $1 AND products.product_id = item.product_id`, [orgId, products.map((product) => product.product_id), embeddings.map((embedding) => JSON.stringify(embedding))]);
  });
}

if (process.argv[1]?.endsWith("embed.ts")) {
  const [orgId, set, database = "DATABASE_URL"] = process.argv.slice(2);
  const url = process.env[database];
  if (!url || !orgId || !set) throw new Error("Pass a company ID and a policy folder (standard or strict).");
  await loadPolicies(url, orgId, set, workersAi);
  await embedProducts(url, orgId, workersAi);
  console.log(`Embedded the ${set} policies and the product descriptions for ${orgId}.`);
}
