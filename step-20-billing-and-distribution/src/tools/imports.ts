import { z } from "zod";
import { reserveWorkUsage, workUsageCharge } from "../billing/plans";
import { confirmationInputFields, withConfirmation, withConfirmationOutput } from "../confirm";
import { importBatchSize, importQueueName, maxImportChars, parseImportCsv } from "../imports";
import type { ImportMessage } from "../imports";
import { withSpan } from "../observability";
import { defaultFreePlan, tenantEnvelope } from "../tenant";
import { attempt, readOnly, requireAdmin, storable, success, ToolError } from "./shared";
import type { Register } from "./shared";

const bulkImportOutput = z.strictObject({
  importId: z.uuid(),
  totalRows: z.number(),
  batches: z.number(),
  status: z.literal("running"),
});

const importStatusOutput = z.strictObject({
  importId: z.uuid(),
  status: z.enum(["running", "finished", "refused", "failed"]),
  finished: z.boolean(),
  totalRows: z.number(),
  doneRows: z.number(),
  failedRows: z.number(),
  reason: z.string().nullable(),
  failures: z.array(z.strictObject({ rowNumber: z.number(), reason: z.string() })),
  moreFailures: z.number(),
});

export const registerImportTools: Register = (server, context) => {
  const { env, tenant, inTenant } = context;
  server.registerTool("bulk_import_orders", {
    title: "Bulk import orders",
    description: "Queue a CSV of historical orders to import in the background. Only company admins may use it, and the user must confirm before queueing. The header must be exactly customer_id,product_id,quantity,order_date, with at most 500 rows and 50,000 characters. Returns an importId right away; poll get_import_status to check progress and failed rows.",
    inputSchema: z.strictObject({
      csv: z.string()
        .max(maxImportChars, `CSV is too large: at most ${maxImportChars.toLocaleString("en-US")} characters.`)
        .refine(storable, "Remove the NUL character.")
        .describe("Plain CSV text with header customer_id,product_id,quantity,order_date"),
      ...confirmationInputFields,
    }),
    outputSchema: withConfirmationOutput(bulkImportOutput),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  }, (args, ctx) => attempt("bulk_import_orders", "Could not start the order import right now. Try again shortly.", async () => {
    requireAdmin(tenant);
    const { csv, confirmationToken, confirmationText } = args;
    const parsed = parseImportCsv(csv);
    if ("error" in parsed) throw new ToolError(parsed.error);
    const batches = Math.ceil(parsed.rows.length / importBatchSize);
    const plan = tenant.plan ?? defaultFreePlan;
    const charge = workUsageCharge({ kind: "import", batches }, plan);

    return withConfirmation(server, context, ctx, {
      tool: "bulk_import_orders",
      args,
      confirmationToken,
      confirmationText,
      summary: `Queue a bulk import of ${parsed.rows.length} order row(s) in ${batches} batch(es). Usage: ${charge.shareText}. Imported orders cannot be undone in bulk.`,
      expectedText: "import",
      failureMessage: "Could not start the order import right now. Try again shortly.",
    }, async () => {
      const reserved = await reserveWorkUsage(env, tenant, plan, charge);
      if (!reserved.ok) throw new ToolError(reserved.message);

      const importId = crypto.randomUUID();
      await inTenant((query) => query(
        `INSERT INTO imports (org_id, import_id, user_id, total_rows, status)
         VALUES ($1, $2, $3, $4, 'running')`,
        [tenant.orgId, importId, tenant.userId, parsed.rows.length],
      ));

      const messages: ImportMessage[] = [];
      for (let offset = 0; offset < parsed.rows.length; offset += importBatchSize) {
        messages.push({
          envelope: tenantEnvelope(tenant),
          importId,
          planId: plan.id,
          rows: parsed.rows.slice(offset, offset + importBatchSize),
        });
      }

      try {
        await withSpan("queue.send_batch", {
          "messaging.system": "cloudflare_queues",
          "messaging.destination": importQueueName,
          "messaging.batch.size": messages.length,
          "tenant.org_id": tenant.orgId,
        }, () => env.ORDER_IMPORTS.sendBatch(messages.map((body) => ({ body }))));
      } catch (error) {
        // Mark the import failed so it never sits in "running" forever when enqueueing fails.
        await inTenant((query) => query(
          `UPDATE imports SET status = 'failed', reason = $3
           WHERE org_id = $1 AND import_id = $2 AND status = 'running'`,
          [tenant.orgId, importId, "Could not send import batches to the queue."],
        )).catch(() => {});
        throw error;
      }

      return success(
        `Started import ${importId}: queued ${parsed.rows.length} row(s) in ${messages.length} batch(es). Use get_import_status to check progress.`,
        { importId, totalRows: parsed.rows.length, batches: messages.length, status: "running" },
      );
    });
  }));

  server.registerTool("get_import_status", {
    title: "Get import status",
    description: "Check the progress of a bulk order import you started: rows done, rows failed (up to 10 reasons) and whether it has finished.",
    inputSchema: z.strictObject({
      importId: z.uuid().describe("The importId returned by bulk_import_orders"),
    }),
    outputSchema: importStatusOutput,
    annotations: readOnly,
  }, ({ importId }) => attempt("get_import_status", "Could not read the import status right now. Try again shortly.", async () => {
    const status = await inTenant(async (query) => {
      // Only the starter in the same company may read this import.
      const [job] = await query<{
        total_rows: number;
        status: "running" | "finished" | "refused" | "failed";
        reason: string | null;
      }>(
        `SELECT total_rows, status, reason FROM imports
         WHERE org_id = $1 AND import_id = $2 AND user_id = $3`,
        [tenant.orgId, importId, tenant.userId],
      );
      if (!job) return null;

      const [counts] = await query<{ done_rows: number; failed_rows: number }>(
        `SELECT count(*) FILTER (WHERE status = 'done')::integer AS done_rows,
                count(*) FILTER (WHERE status = 'failed')::integer AS failed_rows
         FROM import_rows WHERE org_id = $1 AND import_id = $2`,
        [tenant.orgId, importId],
      );
      const failures = await query<{ rowNumber: number; reason: string }>(
        `SELECT row_number AS "rowNumber", coalesce(reason, 'Row failed.') AS reason
         FROM import_rows
         WHERE org_id = $1 AND import_id = $2 AND status = 'failed'
         ORDER BY row_number LIMIT 10`,
        [tenant.orgId, importId],
      );
      const doneRows = counts?.done_rows ?? 0;
      const failedRows = counts?.failed_rows ?? 0;
      const finished = job.status !== "running";
      return {
        importId,
        status: job.status,
        finished,
        totalRows: job.total_rows,
        doneRows,
        failedRows,
        reason: job.reason,
        failures,
        moreFailures: Math.max(0, failedRows - failures.length),
      };
    });

    // The same answer for a missing import, a colleague's import, or another company's import.
    if (!status) throw new ToolError(`Import ${importId} was not found.`);

    const detail = status.status === "running"
      ? "is still running"
      : status.status === "finished"
        ? "has finished"
        : `was ${status.status}${status.reason ? ` (${status.reason})` : ""}`;
    const omitted = status.moreFailures > 0 ? ` (${status.moreFailures} more failures omitted)` : "";
    return success(
      `Import ${importId} ${detail}: ${status.doneRows} done, ${status.failedRows} failed out of ${status.totalRows} rows${omitted}.`,
      status,
    );
  }));
};
