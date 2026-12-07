import { defaultFreePlan, inBillingDatabase } from "../tenant";
import type { PlanId, PlanStatus, Tenant, TenantPlan } from "../tenant";
import { companyUsageFor } from "./usage";

export type PlanInfo = {
  id: PlanId;
  name: string;
  monthlyPriceCents: number;
  monthlyLimit: number;
  sortOrder: number;
};

export type CompanyPlan = TenantPlan & {
  stripeCustomerId: string | null;
  stripeSubscriptionId: string | null;
};

export const planRank: Record<PlanId, number> = { free: 0, team: 1, business: 2 };
export const importBatchCallWeight = 10;
export const reportYearCallWeight = 25;

export function isChatGptListing(env: Env): boolean {
  return (env as { CHATGPT_LISTING?: string }).CHATGPT_LISTING === "true";
}

export function isLiveSubscriptionStatus(status: PlanStatus): boolean {
  return status === "active" || status === "trialing" || status === "past_due";
}

export function hasLiveSubscription(plan: Pick<CompanyPlan, "status" | "stripeSubscriptionId">): boolean {
  return Boolean(plan.stripeSubscriptionId) && isLiveSubscriptionStatus(plan.status);
}

export function planLimitHint(env: Env): string {
  return isChatGptListing(env)
    ? "Wait for the next monthly reset or contact your workspace administrator."
    : "Ask a company admin to run upgrade_plan (or check get_my_plan) to upgrade.";
}

export type WorkUsage =
  | { kind: "import"; batches: number }
  | { kind: "report"; years: number };

export type WorkUsageCharge = {
  calls: number;
  additionalCalls: number;
  shareText: string;
};

// Single source of truth for both the confirmation prompt text and the calls counted when work starts.
export function workUsageCharge(
  work: WorkUsage,
  plan: Pick<TenantPlan, "name" | "monthlyLimit">,
): WorkUsageCharge {
  const calls = work.kind === "import"
    ? Math.max(1, work.batches) * importBatchCallWeight
    : Math.max(1, work.years) * reportYearCallWeight;
  const percent = Math.min(100, Math.round((calls / plan.monthlyLimit) * 1000) / 10);
  const shareText = `${calls} calls (${percent}% of your ${plan.name} plan's ${plan.monthlyLimit.toLocaleString("en-US")}-call monthly limit)`;
  // The tool call itself already counted 1 in guardTools, so reserve only the remaining calls.
  return { calls, additionalCalls: Math.max(0, calls - 1), shareText };
}

// Reserves the confirmed call weight right before starting heavy work; fails closed on DO errors.
export async function reserveWorkUsage(
  env: Env,
  tenant: Pick<Tenant, "orgId">,
  plan: Pick<TenantPlan, "name" | "monthlyLimit">,
  charge: WorkUsageCharge,
): Promise<{ ok: true } | { ok: false; message: string }> {
  if (charge.additionalCalls <= 0) return { ok: true };
  try {
    const usage = await companyUsageFor(env, tenant).checkAndRecord(plan.monthlyLimit, charge.additionalCalls);
    if (!usage.allowed) {
      return {
        ok: false,
        message: `Monthly plan limit reached: starting this work uses ${charge.calls} calls (${charge.additionalCalls} more after this call), but only ${usage.remaining} remain on your ${plan.name} plan for ${usage.month} (${usage.used}/${usage.limit} used). ${planLimitHint(env)}`,
      };
    }
    return { ok: true };
  } catch (error) {
    console.error("Usage limit check failed", { errorType: error instanceof Error ? error.name : typeof error });
    return { ok: false, message: "Could not check your company's monthly usage right now. Try again shortly." };
  }
}

type CompanyPlanRow = {
  id: PlanId;
  name: string;
  monthlyPriceCents: number;
  monthlyLimit: number;
  status: PlanStatus;
  currentPeriodEnd: Date | string | null;
  stripeCustomerId: string | null;
  stripeSubscriptionId: string | null;
};

// Reads the company's live plan from Neon. A company with no row defaults to Free.
export async function getCompanyPlan(env: Env, orgId: string): Promise<CompanyPlan> {
  const [row] = await inBillingDatabase(env, orgId, (query) => query<CompanyPlanRow>(
    `SELECT p.plan_id AS id, p.name, p.monthly_price_cents AS "monthlyPriceCents",
            p.monthly_tool_calls AS "monthlyLimit", cp.status,
            cp.current_period_end AS "currentPeriodEnd",
            cp.stripe_customer_id AS "stripeCustomerId",
            cp.stripe_subscription_id AS "stripeSubscriptionId"
     FROM company_plans AS cp
     JOIN plans AS p USING (plan_id)
     WHERE cp.org_id = $1`,
    [orgId],
  ));
  if (!row) return { ...defaultFreePlan, stripeCustomerId: null, stripeSubscriptionId: null };
  const currentPeriodEnd = row.currentPeriodEnd
    ? (row.currentPeriodEnd instanceof Date ? row.currentPeriodEnd : new Date(row.currentPeriodEnd)).toISOString()
    : null;
  const active = row.status === "active" || row.status === "trialing";
  if (!active) {
    return {
      ...defaultFreePlan,
      status: row.status,
      currentPeriodEnd,
      stripeCustomerId: row.stripeCustomerId,
      stripeSubscriptionId: row.stripeSubscriptionId,
    };
  }
  return {
    id: row.id,
    name: row.name,
    monthlyLimit: row.monthlyLimit,
    monthlyPriceCents: row.monthlyPriceCents,
    status: row.status,
    currentPeriodEnd,
    stripeCustomerId: row.stripeCustomerId,
    stripeSubscriptionId: row.stripeSubscriptionId,
  };
}

export function listPlans(env: Env, orgId: string): Promise<PlanInfo[]> {
  return inBillingDatabase(env, orgId, (query) => query<PlanInfo>(
    `SELECT plan_id AS id, name, monthly_price_cents AS "monthlyPriceCents",
            monthly_tool_calls AS "monthlyLimit", sort_order AS "sortOrder"
     FROM plans ORDER BY sort_order ASC`,
  ));
}

export async function listOpenCheckoutSessions(env: Env, orgId: string): Promise<string[]> {
  const rows = await inBillingDatabase(env, orgId, (query) => query<{ session_id: string }>(
    `SELECT session_id FROM checkout_sessions
     WHERE org_id = $1 AND status = 'open'
     ORDER BY created_at ASC`,
    [orgId],
  ));
  return rows.map((row) => row.session_id);
}

export async function markCheckoutSessionExpired(env: Env, orgId: string, sessionId: string): Promise<void> {
  await inBillingDatabase(env, orgId, (query) => query(
    `UPDATE checkout_sessions SET status = 'expired'
     WHERE org_id = $1 AND session_id = $2 AND status = 'open'`,
    [orgId, sessionId],
  ));
}

export async function recordCheckoutSession(
  env: Env,
  orgId: string,
  session: { sessionId: string; planId: PlanId; createdBy: string },
): Promise<void> {
  await inBillingDatabase(env, orgId, (query) => query(
    `INSERT INTO checkout_sessions (org_id, session_id, plan_id, created_by, status)
     VALUES ($1, $2, $3, $4, 'open')`,
    [orgId, session.sessionId, session.planId, session.createdBy],
  ));
}

// Re-checks the company's live plan and usage before queued background work continues.
// Stops work started on a paid plan if the subscription was cancelled or downgraded mid-run.
export async function checkBackgroundPlan(
  env: Env,
  orgId: string,
  startedPlan: PlanId = "free",
): Promise<string | null> {
  const current = await getCompanyPlan(env, orgId);
  if (planRank[startedPlan] > planRank.free) {
    const active = current.status === "active" || current.status === "trialing";
    if (!active || planRank[current.id] < planRank[startedPlan]) {
      return "the company's paid plan was cancelled or downgraded before this work finished.";
    }
  }
  const usage = await companyUsageFor(env, { orgId }).getUsage();
  if (usage.used > current.monthlyLimit) {
    return `the company exceeded its ${current.name} plan monthly limit (${usage.used}/${current.monthlyLimit}).`;
  }
  return null;
}
