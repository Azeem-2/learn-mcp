import { WorkflowEntrypoint } from "cloudflare:workers";
import type { WorkflowEvent, WorkflowStep, WorkflowStepEvent } from "cloudflare:workers";
import { NonRetryableError } from "cloudflare:workflows";
import { z } from "zod";
import type { Query } from "./database";
import { inTenantDatabase, resolveTenant, tenantRoute } from "./tenant";
import type { Tenant, TenantEnvelope } from "./tenant";

export const reportPageSize = 100;
export const reportTopLimit = 25;
export const approvalEventType = "report-approval";
export const approvalTimeout = "7 days" as const;

export const reportStatusSchema = z.enum(["running", "waiting_for_approval", "published", "refused", "failed"]);
export type ReportStatus = z.infer<typeof reportStatusSchema>;

export const reportBucketSchema = z.strictObject({ name: z.string(), orders: z.number(), units: z.number(), revenue: z.number() });
export type ReportBucket = z.infer<typeof reportBucketSchema>;

export const reportSummarySchema = z.strictObject({
  year: z.number(), totalOrders: z.number(), totalUnits: z.number(), totalRevenue: z.number(),
  byMonth: z.array(reportBucketSchema), byProduct: z.array(reportBucketSchema), byCustomer: z.array(reportBucketSchema),
});
export type ReportSummary = z.infer<typeof reportSummarySchema>;

const reportParamsSchema = z.strictObject({
  envelope: z.strictObject({ orgId: z.string().min(1), userId: z.string().min(1), requestId: z.string().min(1) }),
  reportId: z.uuid(), year: z.int().min(1).max(9999),
});
export type ReportWorkflowParams = { envelope: TenantEnvelope; reportId: string; year: number };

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
    WHERE item.org_id = $1 AND orders.order_id = ANY($2::integer[])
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
const topBuckets = (buckets: Record<string, Bucket>, sort: (a: Bucket, b: Bucket) => number): ReportBucket[] =>
  Object.values(buckets).sort(sort).slice(0, reportTopLimit)
    .map(({ name, orders, units, revenueCents }) => ({ name, orders, units, revenue: Math.round(revenueCents) / 100 }));

const combineTotals = (year: number, totals: RunningTotals): ReportSummary => ({
  year, totalOrders: totals.orders, totalUnits: totals.units, totalRevenue: Math.round(totals.revenueCents) / 100,
  byMonth: topBuckets(totals.byMonth, byName),
  byProduct: topBuckets(totals.byProduct, byRevenue),
  byCustomer: topBuckets(totals.byCustomer, byRevenue),
});

const isEngineAbort = (error: unknown) => error instanceof Error && error.message.startsWith("Aborting engine:");
const isStoppedError = (error: unknown) => error instanceof Error && error.message.includes(stoppedPrefix);
const isWaitTimeout = (error: unknown) => error instanceof Error && (error.name === "WorkflowTimeoutError" || /timed out/i.test(error.message));

export class GenerateSalesReport extends WorkflowEntrypoint<Env, ReportWorkflowParams> {
  async run(event: Readonly<WorkflowEvent<ReportWorkflowParams>>, step: WorkflowStep) {
    const parsed = reportParamsSchema.safeParse(event.payload);
    if (!parsed.success) throw new NonRetryableError("Invalid sales report workflow parameters.");
    const { envelope, reportId, year } = parsed.data;

    const endReport = async (status: "refused" | "failed", reason: string, currentStep?: string, database?: string) => {
      const targetDatabase = database ?? (await tenantRoute(this.env, envelope.orgId)).database;
      await inTenantDatabase(this.env, { orgId: envelope.orgId, database: targetDatabase }, (query) =>
        // Only updates a live report owned by this company and starter, so a forged envelope touches nothing.
        query(
          `UPDATE reports SET status = $4, reason = $5, current_step = coalesce($6, current_step), approved_by = NULL, updated_at = now()
           WHERE org_id = $1 AND report_id = $2 AND user_id = $3 AND status IN ('running', 'waiting_for_approval')`,
          [envelope.orgId, reportId, envelope.userId, status, reason, currentStep ?? null],
        ));
    };

    // Re-checks starter authority, stops refused or ended runs without retrying, and runs queries in the tenant's database.
    const inLive = async <T>(
      stepName: string, live: ReportStatus[],
      work: (query: Query, tenant: Tenant) => Promise<T>,
      refuseIf?: (tenant: Tenant) => Promise<string | null>,
    ): Promise<T> => {
      const tenant = await resolveTenant(this.env, envelope);
      const refusal = !tenant ? reasons.starterRemoved : (await refuseIf?.(tenant)) ?? null;
      if (!tenant || refusal) {
        const message = refusal ?? reasons.starterRemoved;
        await endReport("refused", message, stepName, tenant?.database);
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
    };

    try {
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
              `SELECT order_id FROM orders
               WHERE org_id = $1 AND order_date >= make_date($2, 1, 1) AND order_date <= make_date($2, 12, 31) AND order_id > $3
               ORDER BY order_id ASC LIMIT $4`,
              [tenant.orgId, year, afterOrderId, reportPageSize + 1],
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

      const summary = combineTotals(year, running);
      // Safe to repeat: overwrites result and status with the same values, accepting 'waiting_for_approval' on retry.
      await step.do("save-report", stepRetry, () =>
        inLive("save-report", ["running", "waiting_for_approval"], async (query, tenant) => {
          await query(
            `UPDATE reports SET result = $4::jsonb, status = 'waiting_for_approval', current_step = 'wait-for-approval', updated_at = now()
             WHERE org_id = $1 AND report_id = $2 AND user_id = $3 AND status IN ('running', 'waiting_for_approval')`,
            [tenant.orgId, reportId, tenant.userId, JSON.stringify(summary)],
          );
        }));

      let approval: WorkflowStepEvent<ApprovalEventPayload>;
      try {
        approval = await step.waitForEvent<ApprovalEventPayload>("wait-for-approval", { type: approvalEventType, timeout: approvalTimeout });
      } catch (error) {
        if (!isWaitTimeout(error)) throw error;
        // Safe to repeat: marks the still-waiting report refused with the same timeout reason.
        await step.do("refuse-on-timeout", stepRetry, () => endReport("refused", reasons.approvalTimeout, "wait-for-approval"));
        return;
      }

      const approvalPayload = approvalPayloadSchema.safeParse(approval.payload);
      if (!approvalPayload.success) {
        // Safe to repeat: writes the same refused status and reason.
        await step.do("refuse-invalid-approval", stepRetry, () => endReport("refused", reasons.badApproval, "publish"));
        return;
      }

      const { approverUserId } = approvalPayload.data;
      // Safe to repeat: re-checks live authority and writes the same published state, accepting 'published' on retry.
      await step.do("publish", stepRetry, () =>
        inLive("publish", ["waiting_for_approval", "published"], async (query, starter) => {
          await query(
            `UPDATE reports SET status = 'published', current_step = 'published', approved_by = $4, reason = NULL, updated_at = now()
             WHERE org_id = $1 AND report_id = $2 AND user_id = $3 AND status IN ('waiting_for_approval', 'published')`,
            [starter.orgId, reportId, starter.userId, approverUserId],
          );
        }, async (starter) => {
          const approver = await resolveTenant(this.env, { orgId: starter.orgId, userId: approverUserId });
          return approver?.role === "admin" ? null : reasons.approverDemoted;
        }));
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
