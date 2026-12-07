import { WorkflowEntrypoint } from "cloudflare:workers";
import type { WorkflowEvent, WorkflowStep } from "cloudflare:workers";
import { NonRetryableError } from "cloudflare:workflows";
import { z } from "zod";
import { writeAudit } from "./audit";
import { checkBackgroundPlan } from "./billing/plans";
import type { Query } from "./database";
import { withSpan } from "./observability";
import { inTenantDatabase, resolveTenant, tenantRoute } from "./tenant";
import type { PlanId, Tenant, TenantEnvelope } from "./tenant";

export const maxReportYears = 5, reportPageSize = 100, reportTopLimit = 25;
export const confirmEventType = "report-confirmation", confirmTimeout = "1 day" as const, confirmInputKey = "confirm-size";
export const approvalEventType = "report-approval", approvalTimeout = "7 days" as const;

export const reportStatusSchema = z.enum(["running", "waiting_for_confirmation", "waiting_for_approval", "published", "refused", "failed", "cancelled"]);
export type ReportStatus = z.infer<typeof reportStatusSchema>;

export const reportBucketSchema = z.strictObject({ name: z.string(), orders: z.number(), units: z.number(), revenue: z.number() });
export type ReportBucket = z.infer<typeof reportBucketSchema>;

export const reportSummarySchema = z.strictObject({
  year: z.number(), toYear: z.number().optional(), totalOrders: z.number(), totalUnits: z.number(), totalRevenue: z.number(),
  byMonth: z.array(reportBucketSchema), byProduct: z.array(reportBucketSchema), byCustomer: z.array(reportBucketSchema),
});
export type ReportSummary = z.infer<typeof reportSummarySchema>;

const reportParamsSchema = z.strictObject({
  envelope: z.strictObject({ orgId: z.string().min(1), userId: z.string().min(1), requestId: z.string().min(1) }),
  reportId: z.uuid(), year: z.int().min(1).max(9999), endYear: z.int().min(1).max(9999).optional(),
  planId: z.enum(["free", "team", "business"]).optional(),
}).refine(({ year, endYear }) => endYear === undefined || (endYear >= year && endYear - year < maxReportYears));
export type ReportWorkflowParams = { envelope: TenantEnvelope; reportId: string; year: number; endYear?: number; planId?: PlanId };

const confirmPayloadSchema = z.strictObject({ confirm: z.boolean() });
export type ConfirmEventPayload = z.infer<typeof confirmPayloadSchema>;

const approvalPayloadSchema = z.strictObject({ approverUserId: z.string().min(1) });
export type ApprovalEventPayload = z.infer<typeof approvalPayloadSchema>;

type GroupKind = "byMonth" | "byProduct" | "byCustomer";
type Bucket = { name: string; orders: number; units: number; revenueCents: number };
type PageRow = Bucket & { kind: GroupKind | "total"; key: string };
type PageResult = { rows: PageRow[]; lastOrderId: number; hasMore: boolean };
type RunningTotals = { orders: number; units: number; revenueCents: number } & Record<GroupKind, Record<string, Bucket>>;

const stepRetry = { retries: { limit: 3, delay: "5 seconds", backoff: "exponential" }, timeout: "2 minutes" } as const;
const stoppedPrefix = "REPORT_STOPPED:";
const reasons = {
  starterRemoved: "Report refused: the user who started it is no longer a member of this company.",
  starterRemovedConfirm: "Report cancelled: the user who started it is no longer a member of this company.",
  confirmationDeclined: "Report cancelled: the multi-year report was not confirmed.",
  confirmationTimeout: "Report cancelled: confirmation was not received within 1 day.",
  approverDemoted: "Report refused: the approver is no longer a company admin.",
  approvalTimeout: "Report refused: no admin approved it within 7 days.",
  badApproval: "Report refused: the approval event did not identify an approver.",
  unexpectedFailure: "The report run failed unexpectedly. Start a new report to try again.",
} as const;

// Sums one page across all four groupings in integer cents so adding pages never drifts from floating-point rounding.
const pageTotalsSql = `
  WITH page_lines AS (
    SELECT orders.order_id, to_char(orders.order_date, 'YYYY-MM') AS month, products.product_id,
           products.name AS product_name, customers.customer_id, customers.name AS customer_name, item.quantity, item.unit_price
    FROM order_items AS item
    JOIN orders USING (org_id, order_id) JOIN customers USING (org_id, customer_id) JOIN products USING (org_id, product_id)
    WHERE item.org_id = $1 AND orders.order_id = ANY($2::integer[]) AND orders.cancelled_at IS NULL
  )
  SELECT CASE WHEN grouping(month) = 0 THEN 'byMonth' WHEN grouping(product_id) = 0 THEN 'byProduct'
              WHEN grouping(customer_id) = 0 THEN 'byCustomer' ELSE 'total' END AS kind,
         coalesce(month, product_id::text, customer_id::text, 'total') AS key,
         coalesce(month, product_name, customer_name, 'total') AS name,
         count(DISTINCT order_id)::integer AS orders, coalesce(sum(quantity), 0)::integer AS units,
         coalesce(round(sum(quantity * unit_price) * 100), 0)::float8 AS "revenueCents"
  FROM page_lines
  GROUP BY GROUPING SETS ((), (month), (product_id, product_name), (customer_id, customer_name))`;

// Each order belongs to only one keyset page, so adding per-page distinct order counts gives the exact year total.
function mergePage(totals: RunningTotals, rows: PageRow[]) {
  for (const { kind, key, name, orders, units, revenueCents } of rows) {
    const target = kind === "total" ? totals : (totals[kind][key] ??= { name, orders: 0, units: 0, revenueCents: 0 });
    target.orders += orders;
    target.units += units;
    target.revenueCents += revenueCents;
  }
}

const byName = (a: Bucket, b: Bucket) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
const byRevenue = (a: Bucket, b: Bucket) => (b.revenueCents - a.revenueCents) || byName(a, b);
const topBuckets = (buckets: Record<string, Bucket>, sort: (a: Bucket, b: Bucket) => number, limit = reportTopLimit): ReportBucket[] =>
  Object.values(buckets).sort(sort).slice(0, limit)
    .map(({ name, orders, units, revenueCents }) => ({ name, orders, units, revenue: Math.round(revenueCents) / 100 }));

const combineTotals = (year: number, endYear: number, totals: RunningTotals): ReportSummary => ({
  year, ...(endYear > year ? { toYear: endYear } : {}),
  totalOrders: totals.orders, totalUnits: totals.units, totalRevenue: Math.round(totals.revenueCents) / 100,
  byMonth: topBuckets(totals.byMonth, byName, maxReportYears * 12), byProduct: topBuckets(totals.byProduct, byRevenue), byCustomer: topBuckets(totals.byCustomer, byRevenue),
});

const isEngineAbort = (error: unknown) => error instanceof Error && error.message.startsWith("Aborting engine:");
const isStoppedError = (error: unknown) => error instanceof Error && error.message.includes(stoppedPrefix);
const isWaitTimeout = (error: unknown) => error instanceof Error && (error.name === "WorkflowTimeoutError" || /timed out/i.test(error.message));

export class GenerateSalesReport extends WorkflowEntrypoint<Env, ReportWorkflowParams> {
  async run(event: Readonly<WorkflowEvent<ReportWorkflowParams>>, step: WorkflowStep) {
    const parsed = reportParamsSchema.safeParse(event.payload);
    if (!parsed.success) throw new NonRetryableError("Invalid sales report workflow parameters.");
    const { envelope, reportId, year } = parsed.data;
    const endYear = parsed.data.endYear ?? year;
    const startedPlan: PlanId = parsed.data.planId ?? "free";

    const endReport = async (
      status: "refused" | "failed" | "cancelled",
      reason: string,
      currentStep?: string,
      database?: string,
      actor = envelope.userId,
    ) => {
      const targetDatabase = database ?? (await tenantRoute(this.env, envelope.orgId)).database;
      const updated = await inTenantDatabase(this.env, { orgId: envelope.orgId, database: targetDatabase }, (query) =>
        // Only updates a live report owned by this company and starter, so a forged envelope or late step after cancel touches nothing.
        query<{ report_id: string }>(
          `UPDATE reports SET status = $4, reason = $5, current_step = coalesce($6, current_step),
                              input_key = NULL, approved_by = NULL, updated_at = now()
           WHERE org_id = $1 AND report_id = $2 AND user_id = $3 AND status IN ('running', 'waiting_for_confirmation', 'waiting_for_approval')
           RETURNING report_id`,
          [envelope.orgId, reportId, envelope.userId, status, reason, currentStep ?? null],
        ));
      if (updated.length > 0) {
        await writeAudit(this.env, { orgId: envelope.orgId, database: targetDatabase }, {
          actor,
          tool: "background:sales_report",
          result: status === "failed" ? "error" : "refused",
          requestId: envelope.requestId,
        });
      }
    };

    // Re-checks starter authority, stops refused/cancelled or ended runs without retrying, and runs queries in the tenant's database.
    const inLive = async <T>(
      stepName: string, live: ReportStatus[],
      work: (query: Query, tenant: Tenant) => Promise<T>,
      stop?: { status?: "refused" | "cancelled"; missingStarter?: string; actor?: string; check?: (tenant: Tenant) => Promise<string | null> | string | null },
    ): Promise<T> => withSpan("workflow.step", {
      "workflow.name": "GenerateSalesReport",
      "workflow.step": stepName,
      "tenant.org_id": envelope.orgId,
      "request.id": envelope.requestId,
    }, async () => {
      const tenant = await resolveTenant(this.env, envelope);
      const planProblem = tenant ? await checkBackgroundPlan(this.env, tenant.orgId, startedPlan) : null;
      const reason = !tenant
        ? (stop?.missingStarter ?? reasons.starterRemoved)
        : planProblem
          ? `Report refused: ${planProblem}`
          : (await stop?.check?.(tenant)) ?? null;
      if (!tenant || reason) {
        const message = reason ?? reasons.starterRemoved;
        await endReport(stop?.status ?? "refused", message, stepName, tenant?.database, tenant ? (stop?.actor ?? envelope.userId) : envelope.userId);
        throw new NonRetryableError(`${stoppedPrefix}${message}`);
      }
      return inTenantDatabase(this.env, tenant, async (query) => {
        const [job] = await query<{ status: ReportStatus }>(
          "SELECT status FROM reports WHERE org_id = $1 AND report_id = $2 AND user_id = $3 FOR UPDATE",
          [tenant.orgId, reportId, tenant.userId],
        );
        if (!job || !live.includes(job.status)) throw new NonRetryableError(`${stoppedPrefix}stopped`);
        return work(query, tenant);
      });
    });

    const waitForEvent = async (
      stepName: string, type: string, timeout: typeof confirmTimeout | typeof approvalTimeout,
      timeoutStep: string, status: "refused" | "cancelled", reason: string,
    ) => {
      try {
        return await step.waitForEvent(stepName, { type, timeout });
      } catch (error) {
        if (!isWaitTimeout(error)) throw error;
        await step.do(timeoutStep, stepRetry, () => endReport(status, reason, stepName));
        return null;
      }
    };

    try {
      if (endYear > year) {
        // Multi-year reports count orders first and ask the starter to confirm before scanning every page.
        await step.do("count-orders", stepRetry, () =>
          inLive("count-orders", ["running", "waiting_for_confirmation"], async (query, tenant) => {
            const [{ count }] = await query<{ count: number }>(
              "SELECT count(*)::integer AS count FROM orders WHERE org_id = $1 AND cancelled_at IS NULL AND order_date >= make_date($2, 1, 1) AND order_date <= make_date($3, 12, 31)",
              [tenant.orgId, year, endYear],
            );
            await query(
              `UPDATE reports SET status = 'waiting_for_confirmation', current_step = 'wait-for-confirmation', order_count = $4, input_key = $5, updated_at = now()
               WHERE org_id = $1 AND report_id = $2 AND user_id = $3 AND status IN ('running', 'waiting_for_confirmation')`,
              [tenant.orgId, reportId, tenant.userId, count, confirmInputKey],
            );
          }));

        const confirmation = await waitForEvent("wait-for-confirmation", confirmEventType, confirmTimeout, "cancel-on-confirmation-timeout", "cancelled", reasons.confirmationTimeout);
        if (!confirmation) return;

        const confirmed = confirmPayloadSchema.safeParse(confirmation.payload);
        // Re-check live membership after waiting so a removed starter's task cancels instead of continuing.
        await step.do("confirm-size", stepRetry, () =>
          inLive("confirm-size", ["waiting_for_confirmation", "running"], async (query, tenant) => {
            await query(
              `UPDATE reports SET status = 'running', current_step = 'confirmed', input_key = NULL, updated_at = now()
               WHERE org_id = $1 AND report_id = $2 AND user_id = $3 AND status = 'waiting_for_confirmation'`,
              [tenant.orgId, reportId, tenant.userId],
            );
          }, { status: "cancelled", missingStarter: reasons.starterRemovedConfirm, check: () => (confirmed.success && confirmed.data.confirm ? null : reasons.confirmationDeclined) }));
      }

      const running: RunningTotals = { orders: 0, units: 0, revenueCents: 0, byMonth: {}, byProduct: {}, byCustomer: {} };
      for (let page = 1, afterOrderId = 0; ; page++) {
        const stepName = `read-orders-page-${page}`;
        // Safe to repeat: reads the same keyset page (order_id > afterOrderId) and sets current_step to the same name.
        const result = await step.do<PageResult>(stepName, stepRetry, () =>
          inLive(stepName, ["running"], async (query, tenant) => {
            await query(
              "UPDATE reports SET current_step = $4, updated_at = now() WHERE org_id = $1 AND report_id = $2 AND user_id = $3 AND status = 'running'",
              [tenant.orgId, reportId, tenant.userId, stepName],
            );
            // Fetch one extra order ID to know whether another page follows without an empty trailing step.
            const orderRows = await query<{ order_id: number }>(
              `SELECT order_id FROM orders WHERE org_id = $1 AND cancelled_at IS NULL AND order_date >= make_date($2, 1, 1) AND order_date <= make_date($3, 12, 31) AND order_id > $4
               ORDER BY order_id ASC LIMIT $5`,
              [tenant.orgId, year, endYear, afterOrderId, reportPageSize + 1],
            );
            const ids = orderRows.slice(0, reportPageSize).map(({ order_id }) => order_id);
            if (ids.length === 0) return { rows: [], lastOrderId: afterOrderId, hasMore: false };
            const rows = await query<PageRow>(pageTotalsSql, [tenant.orgId, ids]);
            return { rows, lastOrderId: ids[ids.length - 1], hasMore: orderRows.length > reportPageSize };
          }));
        mergePage(running, result.rows);
        if (!result.hasMore) break;
        afterOrderId = result.lastOrderId;
      }

      const summary = combineTotals(year, endYear, running);
      // Safe to repeat: overwrites result and status with the same values, accepting 'waiting_for_approval' on retry.
      await step.do("save-report", stepRetry, () =>
        inLive("save-report", ["running", "waiting_for_approval"], async (query, tenant) => {
          await query(
            `UPDATE reports SET result = $4::jsonb, status = 'waiting_for_approval', current_step = 'wait-for-approval', updated_at = now()
             WHERE org_id = $1 AND report_id = $2 AND user_id = $3 AND status IN ('running', 'waiting_for_approval')`,
            [tenant.orgId, reportId, tenant.userId, JSON.stringify(summary)],
          );
        }));

      const approval = await waitForEvent("wait-for-approval", approvalEventType, approvalTimeout, "refuse-on-timeout", "refused", reasons.approvalTimeout);
      if (!approval) return;

      const approvalPayload = approvalPayloadSchema.safeParse(approval.payload);
      if (!approvalPayload.success) {
        await step.do("refuse-invalid-approval", stepRetry, () => endReport("refused", reasons.badApproval, "publish"));
        return;
      }

      const { approverUserId } = approvalPayload.data;
      // Safe to repeat: re-checks live authority and writes the same published state, accepting 'published' on retry.
      await step.do("publish", stepRetry, async () => {
        const published = await inLive("publish", ["waiting_for_approval", "published"], async (query, starter) => {
          await query(
            `UPDATE reports SET status = 'published', current_step = 'published', approved_by = $4, reason = NULL, updated_at = now()
             WHERE org_id = $1 AND report_id = $2 AND user_id = $3 AND status IN ('waiting_for_approval', 'published')`,
            [starter.orgId, reportId, starter.userId, approverUserId],
          );
          return starter;
        }, {
          actor: approverUserId,
          check: async (starter) => ((await resolveTenant(this.env, { orgId: starter.orgId, userId: approverUserId }))?.role === "admin" ? null : reasons.approverDemoted),
        });
        await writeAudit(this.env, published, {
          actor: approverUserId,
          tool: "background:publish_report",
          result: "ok",
          requestId: envelope.requestId,
        });
      });
    } catch (error) {
      if (isStoppedError(error)) return;
      // Engine pause or eviction aborts are control-flow signals, not failures.
      if (isEngineAbort(error)) throw error;
      // Safe to repeat: marks any unfinished report failed so it never sits in "running" forever.
      await step.do("mark-failed", { retries: { limit: 2, delay: "2 seconds", backoff: "constant" } }, () =>
        endReport("failed", reasons.unexpectedFailure)).catch(() => {});
      throw error;
    }
  }
}
