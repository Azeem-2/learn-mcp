import { z } from "zod";
import {
  getCompanyPlan,
  hasLiveSubscription,
  isChatGptListing,
  listOpenCheckoutSessions,
  listPlans,
  markCheckoutSessionExpired,
  recordCheckoutSession,
} from "../billing/plans";
import {
  BillingConfigError,
  createStripeCheckoutSession,
  createStripePortalSession,
  expireStripeCheckoutSession,
  isStripeConfigured,
} from "../billing/stripe";
import { companyUsageFor } from "../billing/usage";
import { withUrlElicitation } from "../confirm";
import { findMembership } from "../membership";
import { registerAppTool, widgetMeta } from "../widgets";
import { attempt, readOnly, success, ToolError } from "./shared";
import type { Register } from "./shared";

const planIdSchema = z.enum(["free", "team", "business"]);
const paidPlanSchema = z.enum(["team", "business"]);
const planStatusSchema = z.enum(["active", "trialing", "past_due", "canceled"]);

const planOptionSchema = z.strictObject({
  id: planIdSchema,
  name: z.string(),
  monthlyPriceCents: z.number(),
  monthlyLimit: z.number(),
});

const chatGptMyPlanOutput = z.strictObject({
  plan: z.strictObject({
    id: planIdSchema,
    name: z.string(),
    status: planStatusSchema,
    monthlyLimit: z.number(),
    currentPeriodEnd: z.string().nullable(),
  }),
  usage: z.strictObject({
    month: z.string(),
    used: z.number(),
    remaining: z.number(),
    percentUsed: z.number(),
  }),
  billingConfigured: z.boolean(),
  canUpgrade: z.boolean(),
});

const myPlanOutput = z.strictObject({
  plan: z.strictObject({
    id: planIdSchema,
    name: z.string(),
    status: planStatusSchema,
    monthlyLimit: z.number(),
    monthlyPriceCents: z.number().optional(),
    currentPeriodEnd: z.string().nullable(),
  }),
  usage: z.strictObject({
    month: z.string(),
    used: z.number(),
    remaining: z.number(),
    percentUsed: z.number(),
  }),
  billingConfigured: z.boolean(),
  canUpgrade: z.boolean(),
  availablePlans: z.array(planOptionSchema).optional(),
  upgradeHint: z.string().optional(),
});

const upgradePlanOutput = z.strictObject({
  plan: paidPlanSchema,
  status: z.enum(["checkout_created", "portal_created", "pending_webhook", "cancelled"]),
  checkoutUrl: z.string().optional(),
  portalUrl: z.string().optional(),
  message: z.string(),
});

export const registerBillingTools: Register = (server, context) => {
  const { env, tenant } = context;
  const chatGptMode = isChatGptListing(env);

  registerAppTool(server, "get_my_plan", {
    title: "Get my company plan and usage",
    description: chatGptMode
      ? "Show the signed-in company's current plan, monthly tool-call limit, and calls used this month. Always works even when the monthly limit has been reached."
      : "Show the signed-in company's current plan, monthly tool-call limit, and calls used this month. Always works even when the monthly limit has been reached. Never starts a checkout.",
    inputSchema: z.strictObject({}),
    outputSchema: chatGptMode ? chatGptMyPlanOutput : myPlanOutput,
    annotations: readOnly,
    _meta: widgetMeta("plan-status"),
  }, () => attempt("get_my_plan", "Could not read your company's plan and usage right now. Try again shortly.", async () => {
    const [plan, usage] = await Promise.all([
      getCompanyPlan(env, tenant.orgId),
      companyUsageFor(env, tenant).getUsage(),
    ]);
    const remaining = Math.max(0, plan.monthlyLimit - usage.used);
    const percentUsed = Math.min(100, Math.round((usage.used / plan.monthlyLimit) * 1000) / 10);

    if (chatGptMode) {
      // OpenAI plugin guidelines (5.1): keep limits, omit pricing, plan promotion, and upgrade links.
      return success(
        `Current plan: ${plan.name} (${plan.status}). Usage for ${usage.month}: ${usage.used} of ${plan.monthlyLimit} tool calls (${remaining} remaining).`,
        {
          plan: {
            id: plan.id,
            name: plan.name,
            status: plan.status,
            monthlyLimit: plan.monthlyLimit,
            currentPeriodEnd: plan.currentPeriodEnd,
          },
          usage: { month: usage.month, used: usage.used, remaining, percentUsed },
          billingConfigured: false,
          canUpgrade: false,
        },
      );
    }

    const availablePlans = (await listPlans(env, tenant.orgId)).map(({ id, name, monthlyPriceCents, monthlyLimit }) => ({
      id,
      name,
      monthlyPriceCents,
      monthlyLimit,
    }));
    const billingConfigured = isStripeConfigured(env);
    const hasLive = hasLiveSubscription(plan);
    const canUpgrade = tenant.role === "admin" && plan.id !== "business" && billingConfigured;
    const upgradeNote = canUpgrade
      ? (hasLive
        ? " Run upgrade_plan to manage or change your subscription in Stripe's billing portal outside the chat."
        : " Run upgrade_plan to open Stripe Checkout outside the chat.")
      : tenant.role === "admin" && plan.id !== "business" && !billingConfigured
        ? " Billing is not configured on this server yet."
        : "";
    const upgradeHint = canUpgrade
      ? (hasLive
        ? "To change or manage your plan, ask a company admin to run upgrade_plan in chat. Billing opens on Stripe outside this widget."
        : "To upgrade, ask a company admin to run upgrade_plan in chat. Payment opens on Stripe outside this widget.")
      : undefined;

    return success(
      `Current plan: ${plan.name} (${plan.status}). Usage for ${usage.month}: ${usage.used} of ${plan.monthlyLimit} tool calls (${remaining} remaining).${upgradeNote}`,
      {
        plan: {
          id: plan.id,
          name: plan.name,
          status: plan.status,
          monthlyLimit: plan.monthlyLimit,
          monthlyPriceCents: plan.monthlyPriceCents,
          currentPeriodEnd: plan.currentPeriodEnd,
        },
        usage: { month: usage.month, used: usage.used, remaining, percentUsed },
        billingConfigured,
        canUpgrade,
        availablePlans,
        ...(upgradeHint ? { upgradeHint } : {}),
      },
    );
  }));

  // OpenAI plugin guidelines (5.1): omit upgrade_plan completely in ChatGPT listing mode so no prices or Stripe links appear.
  if (chatGptMode) return;

  server.registerTool("upgrade_plan", {
    title: "Upgrade company plan",
    description: "Start a Stripe Checkout session (test mode) for a company without a live subscription, or open Stripe's billing portal to change or fix an existing subscription. Only a company owner or admin may use it. Opens Stripe outside the chat via URL-mode elicitation (or returns a plain HTTPS link as fallback). The plan changes only after Stripe confirms it via webhook.",
    inputSchema: z.strictObject({
      plan: paidPlanSchema.describe("Target paid plan: team ($29/mo, 5,000 calls) or business ($99/mo, 25,000 calls)"),
    }),
    outputSchema: upgradePlanOutput,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  }, (args, ctx) => attempt("upgrade_plan", "Could not start the plan upgrade right now. Try again shortly.", async () => {
    // Re-check live membership and owner/admin role directly in D1 before touching billing.
    const membership = await findMembership(env.AUTH_DB, tenant.userId, tenant.orgId);
    if (!membership || membership.role !== "admin") {
      throw new ToolError("403 Forbidden: only a company owner or admin can upgrade the plan.");
    }

    const planLabel = args.plan === "team" ? "Team" : "Business";
    return withUrlElicitation(server, context, ctx, {
      tool: "upgrade_plan",
      key: "checkout",
      args,
      message: `Open Stripe to update your company to the ${planLabel} plan. Your plan updates only after Stripe confirms it via webhook.`,
      createUrl: async () => {
        const current = await getCompanyPlan(env, tenant.orgId);
        if (current.id === args.plan && current.status === "active") {
          throw new ToolError(`Your company is already on the ${current.name} plan.`);
        }
        try {
          if (hasLiveSubscription(current)) {
            if (!current.stripeCustomerId) {
              throw new ToolError("Your company already has a live subscription, but its Stripe customer record is missing. Contact support before changing plans.");
            }
            const portal = await createStripePortalSession(env, {
              customerId: current.stripeCustomerId,
              subscriptionId: current.stripeSubscriptionId,
              status: current.status as "active" | "trialing" | "past_due",
            });
            return {
              url: portal.url,
              kind: "portal" as const,
              message: current.status === "past_due"
                ? "Open Stripe's billing portal to update your payment method and resolve your past-due subscription. Your plan updates only after Stripe confirms it via webhook."
                : `Open Stripe's billing portal to update your company's subscription to the ${planLabel} plan. Your plan updates only after Stripe confirms it via webhook.`,
            };
          }

          // Expire any older open Checkout sessions first so a company cannot accidentally pay twice.
          const openSessions = await listOpenCheckoutSessions(env, tenant.orgId);
          for (const openId of openSessions) {
            const result = await expireStripeCheckoutSession(env, openId);
            if (result === "complete") {
              throw new ToolError("A payment for your company is already being processed. Check get_my_plan shortly instead of starting another checkout.");
            }
            await markCheckoutSessionExpired(env, tenant.orgId, openId);
          }

          const session = await createStripeCheckoutSession(env, {
            plan: args.plan,
            customerId: current.stripeCustomerId,
          });
          await recordCheckoutSession(env, tenant.orgId, {
            sessionId: session.id,
            planId: args.plan,
            createdBy: tenant.userId,
          });
          return {
            url: session.url,
            kind: "checkout" as const,
            message: `Open Stripe Checkout to upgrade your company to the ${planLabel} plan. Payment happens on Stripe's page, and your plan updates only after Stripe confirms it via webhook.`,
          };
        } catch (error) {
          if (error instanceof BillingConfigError) {
            throw new ToolError(error.message);
          }
          throw error;
        }
      },
      onFallback: (created) => (created.kind === "portal"
        ? success(
            `Open Stripe's billing portal outside the chat to manage your subscription (${planLabel}): ${created.url}\nYour plan updates automatically once Stripe confirms the change via webhook. Call get_my_plan afterwards to check.`,
            {
              plan: args.plan,
              status: "portal_created" as const,
              portalUrl: created.url,
              message: "Open Stripe's billing portal outside the chat; plan changes only after Stripe confirms it via webhook.",
            },
          )
        : success(
            `Open this Stripe Checkout link outside the chat to upgrade to ${planLabel}: ${created.url}\nYour plan updates automatically once Stripe confirms payment via webhook. Call get_my_plan afterwards to check.`,
            {
              plan: args.plan,
              status: "checkout_created" as const,
              checkoutUrl: created.url,
              message: "Open Stripe Checkout outside the chat; plan changes only after Stripe confirms payment via webhook.",
            },
          )),
      onAccept: () => success(
        `Stripe billing page opened for the ${planLabel} plan. Your company's plan changes only when Stripe confirms payment via webhook. Call get_my_plan to check the updated plan.`,
        {
          plan: args.plan,
          status: "pending_webhook",
          message: "Waiting for Stripe webhook confirmation before updating the plan.",
        },
      ),
      onDecline: () => success(
        "Upgrade cancelled. Your company's plan did not change.",
        {
          plan: args.plan,
          status: "cancelled",
          message: "Upgrade cancelled. Your company's plan did not change.",
        },
      ),
    });
  }));
};
