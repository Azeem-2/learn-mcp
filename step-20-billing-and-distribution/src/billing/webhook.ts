import { z } from "zod";
import { writeAudit } from "../audit";
import type { Query } from "../database";
import { inBillingDatabase, lookupBillingCompany } from "../tenant";
import type { PlanId, PlanStatus } from "../tenant";
import { isLiveSubscriptionStatus } from "./plans";
import { BillingConfigError, planIdForPriceId, verifyStripeSignature, webhookSecretFromEnv } from "./stripe";

export const stripeWebhookIdentity = "service:stripe-webhook";

const stripeEventSchema = z.object({
  id: z.string().min(1).max(200),
  type: z.string().min(1).max(120),
  created: z.int().min(0),
  data: z.object({ object: z.record(z.string(), z.unknown()) }),
});

function extractId(value: unknown): string | null {
  if (typeof value === "string" && value.length > 0) return value;
  if (value !== null && typeof value === "object" && "id" in value && typeof value.id === "string" && value.id.length > 0) {
    return value.id;
  }
  return null;
}

function mapStripeStatus(value: unknown): PlanStatus {
  if (value === "active" || value === "trialing" || value === "past_due" || value === "canceled") return value;
  if (value === "incomplete_expired") return "canceled";
  // Anything else (unpaid, paused, incomplete) still exists in Stripe, so a second Checkout must stay blocked.
  return "past_due";
}

function firstSubscriptionItem(obj: Record<string, unknown>): Record<string, unknown> | null {
  const items = obj.items;
  if (items === null || typeof items !== "object" || !("data" in items) || !Array.isArray(items.data)) return null;
  const first = items.data[0];
  return first !== null && typeof first === "object" ? (first as Record<string, unknown>) : null;
}

function firstItemPriceId(obj: Record<string, unknown>): string | null {
  const first = firstSubscriptionItem(obj);
  return first && "price" in first ? extractId(first.price) : null;
}

function unixToIso(value: unknown): string | null {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? new Date(value * 1000).toISOString()
    : null;
}

// Newer Stripe API versions place current_period_end on items.data[0] instead of the subscription root.
function subscriptionPeriodEnd(obj: Record<string, unknown>): string | null {
  const first = firstSubscriptionItem(obj);
  return unixToIso(first?.current_period_end) ?? unixToIso(obj.current_period_end);
}

type StoredPlanRow = {
  plan_id: PlanId;
  status: PlanStatus;
  stripe_subscription_id: string | null;
  last_event_created: string | number;
};

function hasOtherLiveSubscription(current: StoredPlanRow | undefined, eventSubscriptionId: string | null): boolean {
  if (!current?.stripe_subscription_id || !isLiveSubscriptionStatus(current.status)) return false;
  return eventSubscriptionId !== current.stripe_subscription_id;
}

export type UpsertCompanyPlanParams = {
  orgId: string;
  planId: PlanId;
  status: PlanStatus;
  customerId: string | null;
  subscriptionId: string | null;
  expectedSubscriptionId: string | null;
  currentPeriodEnd: string | null;
  eventCreated: number;
  clearSubscription?: boolean;
};

// Atomic upsert that refuses to replace a newer event or a different live subscription,
// even when two first events race before a company_plans row exists for FOR UPDATE to lock.
export async function upsertCompanyPlan(query: Query, params: UpsertCompanyPlanParams): Promise<boolean> {
  const clear = params.clearSubscription === true;
  const [row] = await query<{ org_id: string }>(
    `INSERT INTO company_plans (
       org_id, plan_id, status, stripe_customer_id, stripe_subscription_id,
       current_period_end, last_event_created, updated_at
     )
     VALUES ($1, $2, $3, $4, $5, $6::timestamptz, $7, now())
     ON CONFLICT (org_id) DO UPDATE SET
       plan_id = excluded.plan_id,
       status = excluded.status,
       stripe_customer_id = coalesce(excluded.stripe_customer_id, company_plans.stripe_customer_id),
       stripe_subscription_id = CASE WHEN $8::boolean THEN NULL ELSE coalesce(excluded.stripe_subscription_id, company_plans.stripe_subscription_id) END,
       current_period_end = CASE WHEN $8::boolean THEN NULL ELSE coalesce(excluded.current_period_end, company_plans.current_period_end) END,
       last_event_created = excluded.last_event_created,
       updated_at = now()
     WHERE company_plans.last_event_created <= excluded.last_event_created
       AND (
         company_plans.stripe_subscription_id IS NULL
         OR company_plans.status NOT IN ('active', 'trialing', 'past_due')
         OR company_plans.stripe_subscription_id = $9
       )
     RETURNING org_id`,
    [
      params.orgId,
      params.planId,
      params.status,
      params.customerId,
      clear ? null : params.subscriptionId,
      clear ? null : params.currentPeriodEnd,
      params.eventCreated,
      clear,
      params.expectedSubscriptionId,
    ],
  );
  return Boolean(row);
}

type WebhookOutcome =
  | "applied"
  | "duplicate"
  | "stale"
  | "other_subscription"
  | "duplicate_subscription"
  | "unknown_company"
  | "unknown_session"
  | "ignored";

async function readStoredPlan(query: Query, orgId: string, lock = false): Promise<StoredPlanRow | undefined> {
  const [row] = await query<StoredPlanRow>(
    `SELECT plan_id, status, stripe_subscription_id, last_event_created
     FROM company_plans WHERE org_id = $1${lock ? " FOR UPDATE" : ""}`,
    [orgId],
  );
  return row;
}

async function recordEventOnce(query: Query, orgId: string, event: z.infer<typeof stripeEventSchema>): Promise<boolean> {
  const [recorded] = await query<{ event_id: string }>(
    `INSERT INTO stripe_events (org_id, event_id, event_type, event_created)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (event_id) DO NOTHING
     RETURNING event_id`,
    [orgId, event.id, event.type, event.created],
  );
  return Boolean(recorded);
}

async function applyBillingEvent(
  env: Env,
  event: z.infer<typeof stripeEventSchema>,
): Promise<{ outcome: WebhookOutcome; orgId?: string }> {
  const obj = event.data.object;

  if (
    event.type === "checkout.session.completed" ||
    event.type === "checkout.session.async_payment_succeeded" ||
    event.type === "checkout.session.async_payment_failed"
  ) {
    const sessionId = extractId(obj.id);
    if (!sessionId) return { outcome: "unknown_session" };
    // Never read metadata for the company ID: resolve only from our server-recorded checkout_sessions row.
    const orgId = await lookupBillingCompany(env, { sessionId });
    if (!orgId) return { outcome: "unknown_company" };

    const customerId = extractId(obj.customer);
    const subscriptionId = extractId(obj.subscription);
    const isFailed = event.type === "checkout.session.async_payment_failed";
    const conflictOutcome: WebhookOutcome = isFailed ? "other_subscription" : "duplicate_subscription";

    const outcome = await inBillingDatabase(env, orgId, async (query): Promise<WebhookOutcome> => {
      if (!(await recordEventOnce(query, orgId, event))) return "duplicate";

      const [session] = await query<{ plan_id: PlanId }>(
        isFailed
          ? `UPDATE checkout_sessions SET status = CASE WHEN status = 'open' THEN 'expired' ELSE status END
             WHERE org_id = $1 AND session_id = $2
             RETURNING plan_id`
          : `UPDATE checkout_sessions SET status = 'completed'
             WHERE org_id = $1 AND session_id = $2
             RETURNING plan_id`,
        [orgId, sessionId],
      );
      if (!session) return "unknown_session";

      const current = await readStoredPlan(query, orgId, true);
      if (hasOtherLiveSubscription(current, subscriptionId)) return conflictOutcome;
      if (current && event.created < Number(current.last_event_created)) return "stale";

      const paymentStatus = typeof obj.payment_status === "string" ? obj.payment_status : null;
      const paid = event.type === "checkout.session.async_payment_succeeded"
        || paymentStatus === "paid"
        || paymentStatus === "no_payment_required";

      const applied = await upsertCompanyPlan(query, isFailed
        ? {
            orgId,
            planId: "free",
            status: "canceled",
            customerId,
            subscriptionId: null,
            expectedSubscriptionId: subscriptionId,
            currentPeriodEnd: null,
            eventCreated: event.created,
            clearSubscription: true,
          }
        : {
            orgId,
            planId: paid ? session.plan_id : "free",
            status: paid ? "active" : "past_due",
            customerId,
            subscriptionId,
            expectedSubscriptionId: subscriptionId,
            currentPeriodEnd: null,
            eventCreated: event.created,
          });
      if (!applied) {
        const latest = await readStoredPlan(query, orgId);
        return hasOtherLiveSubscription(latest, subscriptionId) ? conflictOutcome : "stale";
      }
      return "applied";
    });
    return { outcome, orgId };
  }

  if (
    event.type === "customer.subscription.created" ||
    event.type === "customer.subscription.updated" ||
    event.type === "customer.subscription.deleted"
  ) {
    const subscriptionId = extractId(obj.id);
    const customerId = extractId(obj.customer);
    if (!subscriptionId && !customerId) return { outcome: "unknown_company" };
    // Never read metadata: resolve only from stored subscription or customer IDs.
    const orgId = await lookupBillingCompany(env, { subscriptionId, customerId });
    if (!orgId) return { outcome: "unknown_company" };

    const outcome = await inBillingDatabase(env, orgId, async (query): Promise<WebhookOutcome> => {
      if (!(await recordEventOnce(query, orgId, event))) return "duplicate";

      const current = await readStoredPlan(query, orgId, true);
      if (hasOtherLiveSubscription(current, subscriptionId)) return "other_subscription";
      if (current && event.created < Number(current.last_event_created)) return "stale";
      // "created" is always a subscription's first event, so it is late if we already know the subscription.
      if (event.type === "customer.subscription.created" && current?.stripe_subscription_id === subscriptionId) return "stale";

      const deleted = event.type === "customer.subscription.deleted";
      const status: PlanStatus = deleted ? "canceled" : mapStripeStatus(obj.status);
      const canceled = deleted || status === "canceled";
      const nextPlan: PlanId = canceled
        ? "free"
        : (planIdForPriceId(env, firstItemPriceId(obj)) ?? current?.plan_id ?? "free");
      const periodEnd = canceled ? null : subscriptionPeriodEnd(obj);

      const applied = await upsertCompanyPlan(query, {
        orgId,
        planId: nextPlan,
        status,
        customerId,
        subscriptionId: canceled ? null : subscriptionId,
        expectedSubscriptionId: subscriptionId,
        currentPeriodEnd: periodEnd,
        eventCreated: event.created,
        clearSubscription: canceled,
      });
      if (!applied) {
        const latest = await readStoredPlan(query, orgId);
        return hasOtherLiveSubscription(latest, subscriptionId) ? "other_subscription" : "stale";
      }
      return "applied";
    });
    return { outcome, orgId };
  }

  return { outcome: "ignored" };
}

export async function handleStripeWebhook(request: Request, env: Env): Promise<Response> {
  if (request.method !== "POST") {
    return new Response("Method Not Allowed", { status: 405, headers: { allow: "POST" } });
  }

  let secret: string | null;
  try {
    secret = webhookSecretFromEnv(env);
  } catch (error) {
    if (error instanceof BillingConfigError && error.code === "live_key_refused") {
      return Response.json({ error: error.message }, { status: 500 });
    }
    throw error;
  }
  if (!secret) {
    return Response.json({ error: "Stripe webhook is not configured." }, { status: 503 });
  }

  const rawBody = await request.text();
  const check = await verifyStripeSignature(rawBody, request.headers.get("stripe-signature"), secret);
  if (!check.ok) {
    return Response.json({ error: "Invalid Stripe webhook signature." }, { status: 400 });
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawBody);
  } catch {
    return Response.json({ error: "Invalid JSON payload." }, { status: 400 });
  }

  const event = stripeEventSchema.safeParse(parsedJson);
  if (!event.success) {
    return Response.json({ error: "Invalid Stripe event payload." }, { status: 400 });
  }

  try {
    const { outcome, orgId } = await applyBillingEvent(env, event.data);
    if (orgId && (outcome === "applied" || outcome === "duplicate_subscription")) {
      await writeAudit(env, { orgId }, {
        actor: stripeWebhookIdentity,
        tool: `webhook:${event.data.type}`,
        result: outcome === "applied" ? "ok" : "error",
        requestId: crypto.randomUUID(),
      });
    }
    return Response.json({ received: true, outcome }, { status: 200 });
  } catch (error) {
    console.error("Stripe webhook processing failed", { errorType: error instanceof Error ? error.name : typeof error });
    return Response.json({ error: "Could not process webhook right now." }, { status: 500 });
  }
}
