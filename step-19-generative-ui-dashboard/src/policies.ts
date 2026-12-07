import { z } from "zod";
import type { Query } from "./database";

export const documentIdSchema = z.string().regex(/^[a-z0-9]+(-[a-z0-9]+)*$/, "Use lower-case words joined by hyphens, such as credit-terms.").max(60);
export const passageSchema = z.strictObject({ document: z.string(), line: z.number(), text: z.string(), similarity: z.number() });
export type Passage = z.infer<typeof passageSchema>;

// Below this similarity, the nearest passage is about something else. See NOTES.md for how it was chosen.
export const threshold = 0.53;
export const maxRules = 100;

const asVector = (embedding: number[]) => JSON.stringify(embedding);

// One passage per line. Blank lines and headings aren't rules.
export function splitRules(text: string) {
  return text.split(/\r?\n/).map((content, index) => ({ line: index + 1, content: content.trim() }))
    .filter(({ content }) => content && !content.startsWith("#"));
}

export async function searchPolicies(query: Query, orgId: string, embedding: number[]): Promise<Passage[]> {
  // The index finds near rows before the company filter runs. This makes it keep looking until enough are left.
  await query("SELECT set_config('hnsw.iterative_scan', 'strict_order', true)");
  return query<Passage>(`SELECT document_id AS document, line, content AS text, round((1 - (embedding <=> $2))::numeric, 3)::float8 AS similarity
    FROM policy_passages WHERE org_id = $1 ORDER BY embedding <=> $2 LIMIT 3`, [orgId, asVector(embedding)]);
}

// Replaces the document's previous version. Must run inside a tenant transaction.
export async function saveDocument(query: Query, orgId: string, documentId: string, rules: ReturnType<typeof splitRules>, embeddings: number[][]) {
  await query("DELETE FROM policy_documents WHERE org_id = $1 AND document_id = $2", [orgId, documentId]);
  await query("INSERT INTO policy_documents (org_id, document_id) VALUES ($1, $2)", [orgId, documentId]);
  await query(`INSERT INTO policy_passages (org_id, document_id, line, content, embedding)
    SELECT $1, $2, rule.* FROM unnest($3::integer[], $4::text[], $5::vector[]) AS rule`,
  [orgId, documentId, rules.map(({ line }) => line), rules.map(({ content }) => content), embeddings.map(asVector)]);
}
