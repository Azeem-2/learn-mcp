import type { Query } from "./database";
import { withSpan } from "./observability";
import { confirmEventType, reportSummarySchema } from "./report-workflow";
import type { ConfirmEventPayload, ReportStatus, ReportSummary } from "./report-workflow";
import { tenantEnvelope } from "./tenant";
import { untrustedSuccess } from "./tools/shared";
import type { ToolContext, ToolResult } from "./tools/shared";

export type ReportRow = {
  report_id: string;
  year: number;
  end_year: number | null;
  status: ReportStatus;
  current_step: string;
  order_count: number | null;
  input_key: string | null;
  result: unknown;
  reason: string | null;
  approved_by: string | null;
  created_at: Date | string;
  updated_at: Date | string;
};

export type StartedReportRow = Pick<ReportRow, "report_id" | "year" | "end_year" | "created_at" | "updated_at">;

export const reportPeriodLabel = (year: number, endYear: number) => (endYear > year ? `${year}-${endYear}` : `${year}`);

export type SavedYearReport = {
  runId: string;
  year: number;
  status: ReportStatus;
  approvedBy: string | null;
  summary: ReportSummary;
};

// Reads one report run scoped to the caller's company.
export async function readReportById(query: Query, orgId: string, runId: string): Promise<ReportRow | undefined> {
  const [row] = await query<ReportRow>(
    `SELECT report_id, year, end_year, status, current_step, order_count, input_key,
            result, reason, approved_by, created_at, updated_at
     FROM reports
     WHERE org_id = $1 AND report_id = $2`,
    [orgId, runId],
  );
  return row;
}

// Reads the latest saved single-year report for the caller's company, preferring published over waiting_for_approval.
export async function readSavedYearReport(query: Query, orgId: string, year: number): Promise<SavedYearReport | undefined> {
  const [row] = await query<Pick<ReportRow, "report_id" | "year" | "status" | "approved_by" | "result">>(
    `SELECT report_id, year, status, approved_by, result
     FROM reports
     WHERE org_id = $1
       AND year = $2
       AND (end_year IS NULL OR end_year = $2)
       AND result IS NOT NULL
       AND status IN ('published', 'waiting_for_approval')
     ORDER BY (status = 'published') DESC, updated_at DESC
     LIMIT 1`,
    [orgId, year],
  );
  if (!row || row.result == null) return undefined;
  return {
    runId: row.report_id,
    year: row.year,
    status: row.status,
    approvedBy: row.approved_by,
    summary: reportSummarySchema.parse(row.result),
  };
}

// Inserts the report row durably before creating the Workflow, so tasks/get resolves immediately on return.
export async function startReportRun({ env, tenant, inTenant }: ToolContext, year: number, endYear: number): Promise<StartedReportRow> {
  const runId = crypto.randomUUID();
  const [row] = await inTenant((query) => query<StartedReportRow>(
    `INSERT INTO reports (org_id, report_id, user_id, year, end_year, status, current_step)
     VALUES ($1, $2, $3, $4, $5, 'running', 'starting')
     RETURNING report_id, year, end_year, created_at, updated_at`,
    [tenant.orgId, runId, tenant.userId, year, endYear],
  ));

  try {
    await withSpan("workflow.create", {
      "workflow.name": "GenerateSalesReport",
      "tenant.org_id": tenant.orgId,
    }, () => env.SALES_REPORTS.create({
      id: runId,
      params: {
        envelope: tenantEnvelope(tenant),
        reportId: runId,
        year,
        ...(endYear > year ? { endYear } : {}),
        planId: tenant.plan?.id ?? "free",
      },
    }));
  } catch (error) {
    // Mark the report failed so it never sits in "running" forever when creating the Workflow fails.
    await inTenant((query) => query(
      `UPDATE reports SET status = 'failed', reason = $3, updated_at = now()
       WHERE org_id = $1 AND report_id = $2 AND status = 'running'`,
      [tenant.orgId, runId, "Could not start the report workflow."],
    )).catch(() => {});
    throw error;
  }
  return row;
}

export function formatReportStatus(row: ReportRow): ToolResult {
  const endYear = row.end_year ?? row.year;
  const summary: ReportSummary | null = row.result == null ? null : reportSummarySchema.parse(row.result);
  const data = {
    runId: row.report_id,
    year: row.year,
    ...(endYear > row.year ? { toYear: endYear } : {}),
    status: row.status,
    currentStep: row.current_step,
    reason: row.reason,
    approvedBy: row.approved_by,
    ...(row.order_count !== null ? { orderCount: row.order_count } : {}),
    summary,
  };
  const period = reportPeriodLabel(row.year, endYear);
  const countNote = row.status === "waiting_for_confirmation" && row.order_count !== null
    ? ` Covers ${row.order_count} order(s). Call confirm_sales_report to continue or cancel.`
    : "";
  const totalsNote = summary
    ? ` Summary: ${summary.totalOrders} order(s), ${summary.totalUnits} unit(s), total revenue ${summary.totalRevenue}.`
    : "";
  const reasonNote = row.reason ? ` Reason: ${row.reason}` : "";
  return untrustedSuccess(
    `Report run ${row.report_id} (${period}) is ${row.status} at step ${row.current_step}.${countNote}${totalsNote}${reasonNote}`,
    data,
  );
}

export type ConfirmationOutcome =
  | { outcome: "not_found" }
  | { outcome: "wrong_status"; status: ReportStatus }
  | { outcome: "already_answered" }
  | { outcome: "sent" };

// Claims the outstanding confirmation once for the report's starter and sends the Workflow event.
export async function submitReportConfirmation(
  { env, tenant, inTenant }: ToolContext,
  { reportId, confirm, expectedKey }: { reportId: string; confirm: boolean; expectedKey?: string },
): Promise<ConfirmationOutcome> {
  const claimed = await inTenant(async (query): Promise<ConfirmationOutcome & { key?: string }> => {
    const [row] = await query<{ status: ReportStatus; input_key: string | null }>(
      `SELECT status, input_key FROM reports
       WHERE org_id = $1 AND report_id = $2 AND user_id = $3
       FOR UPDATE`,
      [tenant.orgId, reportId, tenant.userId],
    );
    if (!row) return { outcome: "not_found" };
    if (row.status !== "waiting_for_confirmation") return { outcome: "wrong_status", status: row.status };
    if (row.input_key === null || (expectedKey !== undefined && row.input_key !== expectedKey)) return { outcome: "already_answered" };
    await query(
      `UPDATE reports SET input_key = NULL, updated_at = now()
       WHERE org_id = $1 AND report_id = $2 AND user_id = $3 AND status = 'waiting_for_confirmation' AND input_key = $4`,
      [tenant.orgId, reportId, tenant.userId, row.input_key],
    );
    return { outcome: "sent", key: row.input_key };
  });
  if (claimed.outcome !== "sent" || !claimed.key) return claimed;

  try {
    await withSpan("workflow.send_event", {
      "workflow.name": "GenerateSalesReport",
      "workflow.event_type": confirmEventType,
      "tenant.org_id": tenant.orgId,
    }, async () => {
      const instance = await env.SALES_REPORTS.get(reportId);
      await instance.sendEvent({ type: confirmEventType, payload: { confirm } satisfies ConfirmEventPayload });
    });
  } catch (error) {
    // Release the claim if event delivery fails so the caller can retry.
    await inTenant((query) => query(
      `UPDATE reports SET input_key = $4, updated_at = now()
       WHERE org_id = $1 AND report_id = $2 AND user_id = $3 AND status = 'waiting_for_confirmation' AND input_key IS NULL`,
      [tenant.orgId, reportId, tenant.userId, claimed.key],
    )).catch(() => {});
    throw error;
  }
  return { outcome: "sent" };
}
