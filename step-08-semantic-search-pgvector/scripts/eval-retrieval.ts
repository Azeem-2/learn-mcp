// Measures search by meaning on a temporary local Postgres, so it never touches Neon.
// npm run eval:retrieval       asks the real model and records its answers
// npm run eval:retrieval:test  replays them without a network, as CI does
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { forTenant } from "../src/database.ts";
import type { Embed } from "../src/embeddings.ts";
import { searchPolicies, threshold } from "../src/policies.ts";
import { startTestDatabase } from "../test/database.ts";
import { loadPolicies, workersAi } from "./embed.ts";

const replay = process.argv.includes("--test");
const recording = path.join(import.meta.dirname, "../evals/embeddings.json");
// Each embedding is kept as 1,024 whole numbers from -127 to 127, which is small and changes a similarity by about 0.001.
const recorded: Record<string, string> = replay ? JSON.parse(await readFile(recording, "utf8")) : {};

const embed: Embed = async (texts) => {
  if (!replay) {
    for (const [index, vector] of (await workersAi(texts)).entries()) {
      const scale = 127 / Math.max(...vector.map(Math.abs));
      recorded[texts[index]] = Buffer.from(Int8Array.from(vector, (value) => Math.round(value * scale)).buffer).toString("base64");
    }
  }
  return texts.map((text) => {
    if (!recorded[text]) throw new Error(`No recorded embedding for "${text}". Run npm run eval:retrieval.`);
    return [...new Int8Array(Buffer.from(recorded[text], "base64"))];
  });
};
// CI fails if either number drops.
const minimum = { found: 10, abstained: 2 };

type Question = { company: string; question: string; expect: string; words?: string };
const { questions, productCodeQuestions } = JSON.parse(await readFile(path.join(import.meta.dirname, "../evals/retrieval.json"), "utf8")) as Record<string, Question[]>;

const { app, owner } = await startTestDatabase();
for (const company of ["standard", "strict"]) await loadPolicies(owner, company, company, embed);

async function search({ company, question }: Question) {
  const [embedding] = await embed([question]);
  const passages = await forTenant(app, { orgId: company }, (query) => searchPolicies(query, company, embedding));
  return { best: passages[0].similarity, places: passages.filter(({ similarity }) => similarity >= threshold).map(({ document, line }) => `${document}:${line}`) };
}

const counts = { found: 0, abstained: 0 };
for (const item of questions) {
  const { best, places } = await search(item);
  const right = item.expect === "abstain" ? !places.length : places.includes(item.expect);
  if (right) counts[item.expect === "abstain" ? "abstained" : "found"] += 1;
  console.log(`${right ? "ok  " : "MISS"} ${best.toFixed(3)} ${item.company.padEnd(8)} ${item.expect.padEnd(14)} got ${places.join(", ") || "abstain"}`);
}

console.log("\nProduct codes: by meaning, and by words");
for (const item of productCodeQuestions) {
  const { places } = await search(item);
  const byWords = await forTenant(app, { orgId: item.company }, (query) =>
    query<{ place: string }>("SELECT document_id || ':' || line AS place FROM policy_passages WHERE org_id = $1 AND strpos(content, $2) > 0", [item.company, item.words]));
  console.log(`${item.expect.padEnd(14)} meaning: ${places.join(", ") || "abstain"} | words: ${byWords.map(({ place }) => place).join(", ") || "nothing"}`);
}

console.log(`\nFound in the top three: ${counts.found}/10. Abstained correctly: ${counts.abstained}/2. Threshold: ${threshold}.`);
if (!replay) await writeFile(recording, `${JSON.stringify(recorded, null, 1)}
`);
process.exit(counts.found < minimum.found || counts.abstained < minimum.abstained ? 1 : 0);
