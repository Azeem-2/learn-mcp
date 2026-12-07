// Turns texts into embeddings. A question and the passages it searches must use the same model:
// another model's numbers mean something else, so the distances between them would be noise.
export type Embed = (texts: string[]) => Promise<number[][]>;
export const embeddingModel = "@cf/baai/bge-m3";
const dimensions = 1024;

export function checked(vectors: unknown, count: number): number[][] {
  const valid = Array.isArray(vectors) && vectors.length === count
    && vectors.every((vector) => Array.isArray(vector) && vector.length === dimensions && vector.every(Number.isFinite));
  if (!valid) throw new Error(`Expected ${count} embeddings of ${dimensions} numbers.`);
  return vectors as number[][];
}

export function embedderFor(env: Env): Embed {
  if ((env as { EMBEDDER?: string }).EMBEDDER === "test") return testEmbed;
  return async (texts) => checked((await env.AI.run(embeddingModel, { text: texts }) as { data?: unknown }).data, texts.length);
}

// For tests and CI: no network, and the same text always gives the same numbers. It only matches words
// that start alike, so it can't judge meaning.
export const testEmbed: Embed = async (texts) => texts.map((text) => {
  const vector = new Array<number>(dimensions).fill(0);
  for (const word of text.toLowerCase().match(/[\p{L}\d]{4,}/gu) ?? ["empty"]) {
    let hash = 7;
    for (const character of word.slice(0, 5)) hash = (hash * 31 + character.codePointAt(0)!) % 1_000_003;
    vector[hash % dimensions] += 1;
  }
  const length = Math.hypot(...vector);
  return vector.map((value) => value / length);
});
