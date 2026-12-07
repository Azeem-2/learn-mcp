import { z } from "zod";
import { writeAudit } from "./audit";
import { checkBackgroundPlan } from "./billing/plans";
import type { Query } from "./database";
import { publishOutboxPositions } from "./delivery";
import { withSpan } from "./observability";
import { insertOrder, maxItemQuantity } from "./orders";
import { inTenantDatabase, resolveTenant, tenantRoute } from "./tenant";

export const importQueueName = "learn-mcp-step-20-order-imports";
export const importDlqName = "learn-mcp-step-20-order-imports-dlq";
export const stagingImportQueueName = "learn-mcp-step-20-staging-order-imports";
export const stagingImportDlqName = "learn-mcp-step-20-staging-order-imports-dlq";
export const isImportQueue = (queue: string) => queue === importQueueName || queue === stagingImportQueueName;
export const isImportDlq = (queue: string) => queue === importDlqName || queue === stagingImportDlqName;
export const importHeader = ["customer_id", "product_id", "quantity", "order_date"] as const;
export const maxImportChars = 50_000;
export const maxImportRows = 500;
export const importBatchSize = 50;

export type ImportRowInput = { rowNumber: number; fields: string[] };

const envelopeSchema = z.strictObject({
  orgId: z.string().min(1).max(128),
  userId: z.string().min(1).max(128),
  requestId: z.string().min(1).max(128),
});

export const importMessageSchema = z.strictObject({
  envelope: envelopeSchema,
  importId: z.uuid(),
  planId: z.enum(["free", "team", "business"]).optional(),
  rows: z.array(z.strictObject({
    rowNumber: z.int().min(1),
    fields: z.array(z.string().max(200)).max(20),
  })).min(1).max(importBatchSize),
});
export type ImportMessage = z.infer<typeof importMessageSchema>;

const wholeNumber = (label: string, max: number) =>
  z.string().trim()
    .refine((value) => /^-?\d+$/.test(value), `${label} must be a whole number.`)
    .transform((value) => Number(value))
    .pipe(z.int().min(1, `${label} must be at least 1.`).max(max, `${label} must be at most ${max}.`));

const csvRowSchema = z.strictObject({
  customerId: wholeNumber("customer_id", 2_147_483_647),
  productId: wholeNumber("product_id", 2_147_483_647),
  quantity: wholeNumber("quantity", maxItemQuantity),
  orderDate: z.string().trim().pipe(
    z.iso.date("order_date must be a valid YYYY-MM-DD date.")
      .refine((value) => value >= "0001", "order_date must use a year from 0001."),
  ),
});

// Parses plain RFC 4180 CSV (CRLF or LF, blank lines and quoted fields).
export function parseImportCsv(text: string): { rows: ImportRowInput[] } | { error: string } {
  if (text.length > maxImportChars) {
    return { error: `CSV is too large: at most ${maxImportChars.toLocaleString("en-US")} characters.` };
  }
  const input = text.replace(/^\uFEFF/, "");
  const records: string[][] = [];
  let record: string[] = [];
  let field = "";
  let inQuotes = false;
  let fieldStart = true;

  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (inQuotes) {
      if (ch === '"') {
        if (input[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }
    if (fieldStart && ch === '"') {
      inQuotes = true;
      fieldStart = false;
    } else if (ch === ",") {
      record.push(field);
      field = "";
      fieldStart = true;
    } else if (ch === "\r" || ch === "\n") {
      if (ch === "\r" && input[i + 1] === "\n") i++;
      record.push(field);
      records.push(record);
      record = [];
      field = "";
      fieldStart = true;
    } else {
      field += ch;
      fieldStart = false;
    }
  }
  if (inQuotes) return { error: "Invalid CSV: unclosed quote." };
  if (record.length > 0 || field.length > 0) {
    record.push(field);
    records.push(record);
  }

  const nonEmpty = records.filter((cells) => cells.some((cell) => cell.trim() !== ""));
  if (nonEmpty.length === 0) {
    return { error: `CSV is empty. Include the header ${importHeader.join(",")} and at least one order row.` };
  }
  const [header, ...dataRows] = nonEmpty;
  if (header.length !== importHeader.length || !importHeader.every((name, index) => header[index] === name)) {
    return { error: `Wrong CSV header. Expected exactly: ${importHeader.join(",")}.` };
  }
  if (dataRows.length === 0) {
    return { error: "CSV has no order rows. Add at least one row below the header." };
  }
  if (dataRows.length > maxImportRows) {
    return { error: `Too many rows: at most ${maxImportRows} rows per import.` };
  }
  return { rows: dataRows.map((fields, index) => ({ rowNumber: index + 1, fields })) };
}

function validateImportRow(fields: string[]): { row: z.infer<typeof csvRowSchema> } | { error: string } {
  if (fields.length !== importHeader.length) {
    return { error: `Expected ${importHeader.length} columns (${importHeader.join(", ")}), got ${fields.length}.` };
  }
  const parsed = csvRowSchema.safeParse({
    customerId: fields[0],
    productId: fields[1],
    quantity: fields[2],
    orderDate: fields[3],
  });
  if (!parsed.success) return { error: parsed.error.issues[0]?.message ?? "Invalid row." };
  return { row: parsed.data };
}

async function markImportRefused(
  env: Env,
  orgId: string,
  userId: string,
  importId: string,
  reason: string,
  requestId: string,
  database?: string,
) {
  const targetDatabase = database ?? (await tenantRoute(env, orgId)).database;
  const updated = await inTenantDatabase(env, { orgId, database: targetDatabase }, (query) =>
    // Only refuses an import owned by this company and starter, so a forged envelope touches nothing.
    query<{ import_id: string }>(
      `UPDATE imports SET status = 'refused', reason = $4
       WHERE org_id = $1 AND import_id = $2 AND user_id = $3 AND status = 'running'
       RETURNING import_id`,
      [orgId, importId, userId, reason],
    ));
  if (updated.length > 0) {
    await writeAudit(env, { orgId, database: targetDatabase }, {
      actor: userId,
      tool: "background:bulk_import",
      result: "refused",
      requestId,
    });
  }
}

async function finishIfComplete(query: Query, orgId: string, importId: string) {
  await query(
    `UPDATE imports SET status = 'finished'
     WHERE org_id = $1 AND import_id = $2 AND status = 'running'
       AND (SELECT count(*) FROM import_rows WHERE org_id = $1 AND import_id = $2) >= total_rows`,
    [orgId, importId],
  );
}

async function recordFailedRow(query: Query, orgId: string, importId: string, rowNumber: number, reason: string) {
  await query(
    `INSERT INTO import_rows (org_id, import_id, row_number, status, reason)
     VALUES ($1, $2, $3, 'failed', $4)
     ON CONFLICT (org_id, import_id, row_number) DO NOTHING`,
    [orgId, importId, rowNumber, reason],
  );
}

// Re-checks membership, admin role and live company plan right before touching data, because a user
// may have been removed/demoted or the company's subscription cancelled after queueing the import.
async function authorizeBatch(env: Env, { envelope, importId, planId }: ImportMessage) {
  const tenant = await resolveTenant(env, envelope);
  if (!tenant) {
    await markImportRefused(
      env,
      envelope.orgId,
      envelope.userId,
      importId,
      "Import refused: the user who started it is no longer a member of this company.",
      envelope.requestId,
    );
    return null;
  }
  if (tenant.role !== "admin") {
    await markImportRefused(
      env,
      tenant.orgId,
      tenant.userId,
      importId,
      "Import refused: the user who started it is no longer a company admin.",
      envelope.requestId,
      tenant.database,
    );
    return null;
  }
  const planProblem = await checkBackgroundPlan(env, tenant.orgId, planId ?? "free");
  if (planProblem) {
    await markImportRefused(
      env,
      tenant.orgId,
      tenant.userId,
      importId,
      `Import refused: ${planProblem}`,
      envelope.requestId,
      tenant.database,
    );
    return null;
  }
  return tenant;
}

async function processImportMessage(env: Env, payload: ImportMessage) {
  const tenant = await authorizeBatch(env, payload);
  if (!tenant) return;

  const outcome = await inTenantDatabase(env, tenant, async (query) => {
    const positions: number[] = [];
    // Lock the import row so concurrent batches serialize their completion check, and confirm
    // the import actually belongs to this company and starter.
    const [job] = await query<{ status: string }>(
      `SELECT status FROM imports
       WHERE org_id = $1 AND import_id = $2 AND user_id = $3
       FOR UPDATE`,
      [tenant.orgId, payload.importId, tenant.userId],
    );
    if (!job || job.status !== "running") return { ran: false, positions };

    const alreadyRecorded = new Set(
      (await query<{ row_number: number }>(
        `SELECT row_number FROM import_rows
         WHERE org_id = $1 AND import_id = $2 AND row_number = ANY($3::integer[])`,
        [tenant.orgId, payload.importId, payload.rows.map(({ rowNumber }) => rowNumber)],
      )).map(({ row_number }) => row_number),
    );

    for (const { rowNumber, fields } of payload.rows) {
      // A redelivered message skips rows already recorded and changes nothing.
      if (alreadyRecorded.has(rowNumber)) continue;
      alreadyRecorded.add(rowNumber);

      const validated = validateImportRow(fields);
      if ("error" in validated) {
        await recordFailedRow(query, tenant.orgId, payload.importId, rowNumber, validated.error);
        continue;
      }

      // insertOrder inserts the order row before checking products and expects a rollback on { missing }.
      // A savepoint undoes only this row so valid rows in the same batch still commit.
      await query("SAVEPOINT import_row");
      const result = await insertOrder(
        query,
        tenant.orgId,
        {
          customerId: validated.row.customerId,
          items: [{ productId: validated.row.productId, quantity: validated.row.quantity }],
        },
        `import:${payload.importId}:${rowNumber}`,
        validated.row.orderDate,
      );
      if ("missing" in result) {
        await query("ROLLBACK TO SAVEPOINT import_row");
        await query("RELEASE SAVEPOINT import_row");
        await recordFailedRow(query, tenant.orgId, payload.importId, rowNumber, `${result.missing} was not found.`);
        continue;
      }
      await query("RELEASE SAVEPOINT import_row");
      positions.push(...result.eventPositions);
      await query(
        `INSERT INTO import_rows (org_id, import_id, row_number, status, order_id)
         VALUES ($1, $2, $3, 'done', $4)
         ON CONFLICT (org_id, import_id, row_number) DO NOTHING`,
        [tenant.orgId, payload.importId, rowNumber, result.order.orderId],
      );
    }

    await finishIfComplete(query, tenant.orgId, payload.importId);
    return { ran: true, positions };
  });

  await publishOutboxPositions(env, tenant, outcome.positions);
  if (outcome.ran) {
    await writeAudit(env, tenant, {
      actor: tenant.userId,
      tool: "background:bulk_import",
      result: "ok",
      requestId: payload.envelope.requestId,
    });
  }
}

async function processDeadLetterMessage(env: Env, payload: ImportMessage) {
  const tenant = await authorizeBatch(env, payload);
  if (!tenant) return;

  const ran = await inTenantDatabase(env, tenant, async (query) => {
    const [job] = await query<{ status: string }>(
      `SELECT status FROM imports
       WHERE org_id = $1 AND import_id = $2 AND user_id = $3
       FOR UPDATE`,
      [tenant.orgId, payload.importId, tenant.userId],
    );
    if (!job || job.status !== "running") return false;

    // ON CONFLICT DO NOTHING ensures rows already imported are never overwritten by a dead-letter entry.
    for (const { rowNumber } of payload.rows) {
      await recordFailedRow(
        query,
        tenant.orgId,
        payload.importId,
        rowNumber,
        "Could not process this batch after repeated retries.",
      );
    }

    await finishIfComplete(query, tenant.orgId, payload.importId);
    return true;
  });
  if (ran) {
    await writeAudit(env, tenant, {
      actor: tenant.userId,
      tool: "background:bulk_import_dlq",
      result: "error",
      requestId: payload.envelope.requestId,
    });
  }
}

export async function handleImportQueue(batch: MessageBatch, env: Env) {
  const isDeadLetter = isImportDlq(batch.queue);
  if (!isDeadLetter && !isImportQueue(batch.queue)) {
    console.error("Unexpected queue name", { queue: batch.queue });
    batch.ackAll();
    return;
  }

  return withSpan("queue.consume", {
    "messaging.system": "cloudflare_queues",
    "messaging.source": batch.queue,
    "messaging.batch.size": batch.messages.length,
  }, async () => {
    for (const message of batch.messages) {
      const parsed = importMessageSchema.safeParse(message.body);
      if (!parsed.success) {
        // A malformed message cannot succeed on retry, so acknowledge and drop it.
        console.error("Invalid import queue message", { queue: batch.queue });
        message.ack();
        continue;
      }

      try {
        // A wrong row is a permanent data error: processImportMessage records it in import_rows and
        // acknowledges the message so it is never retried. A thrown error here is a transient database
        // or network failure, so we call retry() and let Queues try again (or move it to the DLQ).
        if (isDeadLetter) {
          await processDeadLetterMessage(env, parsed.data);
        } else {
          await processImportMessage(env, parsed.data);
        }
        message.ack();
      } catch (error) {
        console.error("Import queue message failed", {
          queue: batch.queue,
          errorType: error instanceof Error ? error.name : typeof error,
        });
        message.retry();
      }
    }
  });
}
