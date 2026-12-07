import {
  CLIENT_CAPABILITIES_META_KEY,
  MissingRequiredClientCapabilityError,
  ProtocolError,
  ProtocolErrorCode,
} from "@modelcontextprotocol/server";
import type { McpServer, ServerContext } from "@modelcontextprotocol/server";
import { z } from "zod";
import { withSpan } from "./observability";
import { formatReportStatus, reportPeriodLabel, submitReportConfirmation } from "./report-runs";
import type { ReportRow, StartedReportRow } from "./report-runs";
import type { ReportStatus } from "./report-workflow";
import type { ToolContext } from "./tools/shared";

export const tasksExtensionId = "io.modelcontextprotocol/tasks";
export const taskPollIntervalMs = 3_000;

const taskNotFound = "Task not found.";
const cancelledByCaller = "Report cancelled by the user.";
const uuidSchema = z.uuid();

export type CreateTaskResult = {
  resultType: "task";
  taskId: string;
  status: "working";
  statusMessage: string;
  createdAt: string;
  lastUpdatedAt: string;
  ttlMs: number | null;
  pollIntervalMs: number;
};

const baseTaskFields = {
  taskId: z.string(), statusMessage: z.string().optional(), createdAt: z.string(),
  lastUpdatedAt: z.string(), ttlMs: z.number().int().nullable(), pollIntervalMs: z.number().int().optional(),
};
const getTaskResultSchema = z.discriminatedUnion("status", [
  z.strictObject({ ...baseTaskFields, status: z.literal("working") }),
  z.strictObject({ ...baseTaskFields, status: z.literal("input_required"), inputRequests: z.record(z.string(), z.unknown()) }),
  z.strictObject({ ...baseTaskFields, status: z.literal("completed"), result: z.record(z.string(), z.unknown()) }),
  z.strictObject({ ...baseTaskFields, status: z.literal("failed"), error: z.record(z.string(), z.unknown()) }),
  z.strictObject({ ...baseTaskFields, status: z.literal("cancelled") }),
]);
type DetailedTask = z.infer<typeof getTaskResultSchema>;

const taskIdParamsSchema = z.strictObject({ taskId: z.string().min(1).max(64), _meta: z.record(z.string(), z.unknown()).optional() });
const emptyResultSchema = z.strictObject({});
const confirmResponseSchema = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("accept"), content: z.strictObject({ confirm: z.boolean() }) }),
  z.strictObject({ action: z.literal("decline"), content: z.record(z.string(), z.unknown()).optional() }),
  z.strictObject({ action: z.literal("cancel"), content: z.record(z.string(), z.unknown()).optional() }),
]);

const isoTime = (value: Date | string) => (value instanceof Date ? value : new Date(value)).toISOString();
const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);

// Only modern (2026-07-28) requests carry per-request capabilities in the envelope; legacy requests return false.
export function clientSupportsTasks(ctx: ServerContext): boolean {
  const envelope = ctx.mcpReq.envelope as Record<string, unknown> | undefined;
  const capabilities = envelope?.[CLIENT_CAPABILITIES_META_KEY];
  if (!isRecord(capabilities) || !isRecord(capabilities.extensions)) return false;
  return isRecord(capabilities.extensions[tasksExtensionId]);
}

function requireTasksCapability(ctx: ServerContext) {
  if (!clientSupportsTasks(ctx)) {
    throw new MissingRequiredClientCapabilityError(
      { requiredCapabilities: { extensions: { [tasksExtensionId]: {} } } },
      `Missing required client capability: ${tasksExtensionId}`,
    );
  }
}

export function createTaskResult(row: StartedReportRow): CreateTaskResult {
  return {
    resultType: "task",
    taskId: row.report_id,
    status: "working",
    statusMessage: `Started sales report for ${reportPeriodLabel(row.year, row.end_year ?? row.year)}.`,
    createdAt: isoTime(row.created_at),
    lastUpdatedAt: isoTime(row.updated_at),
    ttlMs: null,
    pollIntervalMs: taskPollIntervalMs,
  };
}

function sizeElicitation(year: number, endYear: number, orderCount: number) {
  const period = reportPeriodLabel(year, endYear);
  const unit = orderCount === 1 ? "order" : "orders";
  return {
    method: "elicitation/create",
    params: {
      mode: "form",
      message: `The ${period} sales report covers ${orderCount} ${unit}. Do you want to run it?`,
      requestedSchema: {
        type: "object",
        properties: {
          confirm: { type: "boolean", title: "Run multi-year sales report", description: "Set to true to continue generating the report, or false to cancel." },
        },
        required: ["confirm"],
      },
    },
  };
}

function toDetailedTask(row: ReportRow): DetailedTask {
  const endYear = row.end_year ?? row.year;
  const period = reportPeriodLabel(row.year, endYear);
  const base = { taskId: row.report_id, createdAt: isoTime(row.created_at), lastUpdatedAt: isoTime(row.updated_at), ttlMs: null };
  switch (row.status) {
    case "running":
      return { ...base, status: "working", statusMessage: `Generating ${period} sales report (step ${row.current_step}).`, pollIntervalMs: taskPollIntervalMs };
    case "waiting_for_confirmation":
      if (row.input_key === null) {
        return { ...base, status: "working", statusMessage: "Confirmation received; resuming sales report.", pollIntervalMs: taskPollIntervalMs };
      }
      return {
        ...base, status: "input_required", pollIntervalMs: taskPollIntervalMs,
        statusMessage: `Confirm running the ${period} sales report (${row.order_count ?? 0} orders).`,
        inputRequests: { [row.input_key]: sizeElicitation(row.year, endYear, row.order_count ?? 0) },
      };
    case "waiting_for_approval":
      return {
        ...base, status: "working", pollIntervalMs: taskPollIntervalMs,
        statusMessage: row.approved_by
          ? "Approved; publishing the sales report."
          : `Sales report for ${period} is ready and waiting for a company admin to approve and publish it.`,
      };
    case "published":
      return { ...base, status: "completed", statusMessage: `Sales report for ${period} published.`, result: { ...formatReportStatus(row), isError: false } };
    case "refused":
    case "failed": {
      const message = row.reason ?? (row.status === "refused" ? "The sales report was refused." : "The sales report failed.");
      return { ...base, status: "completed", statusMessage: message, result: { content: [{ type: "text", text: message }], isError: true } };
    }
    case "cancelled":
      return { ...base, status: "cancelled", statusMessage: row.reason ?? cancelledByCaller };
  }
}

export function registerTasks(server: McpServer, context: ToolContext) {
  const { env, tenant, inTenant } = context;
  server.server.registerCapabilities({ tools: { listChanged: false }, extensions: { [tasksExtensionId]: {} } });

  const loadOwnedReport = async (taskId: string): Promise<ReportRow> => {
    if (!uuidSchema.safeParse(taskId).success) throw new ProtocolError(ProtocolErrorCode.InvalidParams, taskNotFound);
    const [row] = await inTenant((query) => query<ReportRow>(
      `SELECT report_id, year, end_year, status, current_step, order_count, input_key,
              result, reason, approved_by, created_at, updated_at
       FROM reports WHERE org_id = $1 AND report_id = $2 AND user_id = $3`,
      [tenant.orgId, taskId, tenant.userId],
    ));
    if (!row) throw new ProtocolError(ProtocolErrorCode.InvalidParams, taskNotFound);
    return row;
  };

  server.server.setRequestHandler("tasks/get", { params: taskIdParamsSchema, result: getTaskResultSchema }, async ({ taskId }, ctx) => {
    requireTasksCapability(ctx);
    return toDetailedTask(await loadOwnedReport(taskId));
  });

  server.server.setRequestHandler("tasks/update", { params: taskIdParamsSchema, result: emptyResultSchema }, async ({ taskId }, ctx) => {
    requireTasksCapability(ctx);
    // Protocol lifts params.inputResponses onto ctx.mcpReq.inputResponses before calling custom handlers.
    const responses = ctx.mcpReq.inputResponses;
    const dropped = ctx.mcpReq.droppedInputResponseKeys;
    if (responses === undefined && dropped === undefined) throw new ProtocolError(ProtocolErrorCode.InvalidParams, "Missing inputResponses.");
    const row = await loadOwnedReport(taskId);
    if (row.status !== "waiting_for_confirmation" || row.input_key === null) return {};
    if (dropped?.includes(row.input_key)) throw new ProtocolError(ProtocolErrorCode.InvalidParams, "Invalid confirmation response.");
    if (!responses || !(row.input_key in responses)) return {};
    const parsed = confirmResponseSchema.safeParse(responses[row.input_key]);
    if (!parsed.success) throw new ProtocolError(ProtocolErrorCode.InvalidParams, "Invalid confirmation response.");
    const confirm = parsed.data.action === "accept" ? parsed.data.content.confirm : false;
    await submitReportConfirmation(context, { reportId: taskId, confirm, expectedKey: row.input_key });
    return {};
  });

  server.server.setRequestHandler("tasks/cancel", { params: taskIdParamsSchema, result: emptyResultSchema }, async ({ taskId }, ctx) => {
    requireTasksCapability(ctx);
    if (!uuidSchema.safeParse(taskId).success) throw new ProtocolError(ProtocolErrorCode.InvalidParams, taskNotFound);
    const cancelled = await inTenant(async (query) => {
      const [row] = await query<{ status: ReportStatus }>(
        "SELECT status FROM reports WHERE org_id = $1 AND report_id = $2 AND user_id = $3 FOR UPDATE",
        [tenant.orgId, taskId, tenant.userId],
      );
      if (!row) throw new ProtocolError(ProtocolErrorCode.InvalidParams, taskNotFound);
      // One guarded update so a finished report cannot become cancelled and a late step sees cancelled.
      const [updated] = await query<{ report_id: string }>(
        `UPDATE reports
         SET status = 'cancelled', reason = $4, input_key = NULL, approved_by = NULL, updated_at = now()
         WHERE org_id = $1 AND report_id = $2 AND user_id = $3
           AND status IN ('running', 'waiting_for_confirmation', 'waiting_for_approval')
         RETURNING report_id`,
        [tenant.orgId, taskId, tenant.userId, cancelledByCaller],
      );
      return updated !== undefined;
    });
    if (cancelled) {
      await withSpan("workflow.terminate", {
        "workflow.name": "GenerateSalesReport",
        "tenant.org_id": tenant.orgId,
      }, () => env.SALES_REPORTS.get(taskId).then((instance) => instance.terminate())).catch((error) => {
        console.error("Task cancel terminate failed", { errorType: error instanceof Error ? error.name : typeof error });
      });
    }
    return {};
  });
}
