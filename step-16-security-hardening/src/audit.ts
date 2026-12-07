import { z } from "zod";
import type { Query, TenantOptions } from "./database";
import { inTenantDatabase, tenantRoute } from "./tenant";

// "pending" means the tool only asked the user to confirm; nothing was changed yet.
export const auditResultSchema = z.enum(["ok", "pending", "refused", "error"]);
export type AuditResult = z.infer<typeof auditResultSchema>;

export const auditEntrySchema = z.strictObject({
  id: z.int().min(1),
  actor: z.string(),
  tool: z.string(),
  result: auditResultSchema,
  requestId: z.string(),
  createdAt: z.string(),
});
export type AuditEntry = z.infer<typeof auditEntrySchema>;

type AuditRow = {
  id: string;
  actor: string;
  tool: string;
  result: AuditResult;
  requestId: string;
  createdAt: Date | string;
};

// Records one audit row (never arguments or personal data). Never throws, so a failed audit write
// cannot turn an already-completed write into an error; failures are logged without sensitive details.
export async function writeAudit(
  env: Env,
  target: { orgId: string; database?: string },
  entry: { actor: string; tool: string; result: AuditResult; requestId: string },
  options?: TenantOptions,
): Promise<void> {
  try {
    const database = target.database ?? (await tenantRoute(env, target.orgId, options)).database;
    await inTenantDatabase(env, { orgId: target.orgId, database }, (query) =>
      query(
        `INSERT INTO audit_log (org_id, actor, tool, result, request_id)
         VALUES ($1, $2, $3, $4, $5)`,
        [target.orgId, entry.actor, entry.tool, entry.result, entry.requestId],
      ), options);
  } catch (error) {
    console.error("Audit log write failed", {
      tool: entry.tool,
      result: entry.result,
      errorType: error instanceof Error ? error.name : typeof error,
    });
  }
}

export async function listAuditLog(
  query: Query,
  orgId: string,
  options: { tool?: string; result?: AuditResult; limit: number; beforeId?: number },
): Promise<{ entries: AuditEntry[]; nextCursor: string | null }> {
  const rows = await query<AuditRow>(
    `SELECT audit_id::text AS id, actor, tool, result, request_id AS "requestId", created_at AS "createdAt"
     FROM audit_log
     WHERE org_id = $1
       AND ($2::text IS NULL OR tool = $2)
       AND ($3::text IS NULL OR result = $3)
       AND ($4::bigint IS NULL OR audit_id < $4)
     ORDER BY audit_id DESC
     LIMIT $5`,
    [orgId, options.tool ?? null, options.result ?? null, options.beforeId ?? null, options.limit + 1],
  );
  const entries = rows.slice(0, options.limit).map((row) => ({
    id: Number(row.id),
    actor: row.actor,
    tool: row.tool,
    result: row.result,
    requestId: row.requestId,
    createdAt: (row.createdAt instanceof Date ? row.createdAt : new Date(row.createdAt)).toISOString(),
  }));
  const last = rows.length > options.limit ? entries.at(-1) : undefined;
  return { entries, nextCursor: last ? String(last.id) : null };
}
