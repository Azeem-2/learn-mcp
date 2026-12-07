import { z } from "zod";
import { constantTimeEqual } from "../delivery";
import type { PlanId } from "../tenant";

export const stripeApiBase = "https://api.stripe.com/v1";
export const stripeWebhookToleranceSeconds = 300;
export type PaidPlanId = Exclude<PlanId, "free">;

export class BillingConfigError extends Error {
  readonly code: "not_configured" | "live_key_refused";
  constructor(code: "not_configured" | "live_key_refused", message: string) {
    super(message);
    this.name = "BillingConfigError";
    this.code = code;
  }
}

const checkoutResponseSchema = z.object({
  id: z.string().startsWith("cs_"),
  url: z.url().refine((value) => value.startsWith("https://"), "Checkout URL must use HTTPS."),
});

const portalResponseSchema = z.object({
  id: z.string().startsWith("bps_"),
  url: z.url().refine((value) => value.startsWith("https://"), "Billing portal URL must use HTTPS."),
});

// Only this module reads STRIPE_SECRET_KEY and STRIPE_WEBHOOK_SECRET from env.
export function assertTestStripeKey(key: string | undefined): string {
  const trimmed = key?.trim() ?? "";
  if (!trimmed) {
    throw new BillingConfigError("not_configured", "Billing is not set up on this server yet.");
  }
  if (!trimmed.startsWith("sk_test_") && !trimmed.startsWith("rk_test_")) {
    throw new BillingConfigError(
      "live_key_refused",
      "Refusing to start billing: only Stripe test-mode keys (sk_test_ or rk_test_) are allowed.",
    );
  }
  return trimmed;
}

type StripeEnv = {
  STRIPE_SECRET_KEY?: string;
  STRIPE_WEBHOOK_SECRET?: string;
  STRIPE_PRICE_TEAM?: string;
  STRIPE_PRICE_BUSINESS?: string;
};

export function isStripeConfigured(env: Env): boolean {
  const s = env as StripeEnv;
  const key = s.STRIPE_SECRET_KEY?.trim() ?? "";
  const hasTestKey = key.startsWith("sk_test_") || key.startsWith("rk_test_");
  const hasPrices = Boolean(s.STRIPE_PRICE_TEAM?.trim() && s.STRIPE_PRICE_BUSINESS?.trim());
  return hasTestKey && hasPrices;
}

export function priceIdForPlan(env: Env, plan: PaidPlanId): string {
  const s = env as StripeEnv;
  const value = (plan === "team" ? s.STRIPE_PRICE_TEAM : s.STRIPE_PRICE_BUSINESS)?.trim() ?? "";
  if (!value) {
    throw new BillingConfigError("not_configured", `Billing price for the ${plan} plan is not configured yet.`);
  }
  return value;
}

export function planIdForPriceId(env: Env, priceId: string | null | undefined): PaidPlanId | null {
  if (!priceId) return null;
  const s = env as StripeEnv;
  if (s.STRIPE_PRICE_TEAM?.trim() && priceId === s.STRIPE_PRICE_TEAM.trim()) return "team";
  if (s.STRIPE_PRICE_BUSINESS?.trim() && priceId === s.STRIPE_PRICE_BUSINESS.trim()) return "business";
  return null;
}

export function webhookSecretFromEnv(env: Env): string | null {
  const s = env as StripeEnv;
  // Refuse billing webhooks if a live Stripe secret key is loaded.
  const apiKey = s.STRIPE_SECRET_KEY?.trim() ?? "";
  if (apiKey) assertTestStripeKey(apiKey);
  const secret = s.STRIPE_WEBHOOK_SECRET?.trim() ?? "";
  return secret || null;
}

export async function createStripeCheckoutSession(
  env: Env,
  options: { plan: PaidPlanId; customerId?: string | null },
): Promise<{ id: string; url: string }> {
  const apiKey = assertTestStripeKey(env.STRIPE_SECRET_KEY);
  const priceId = priceIdForPlan(env, options.plan);
  const successUrl = new URL("/billing/success", env.BETTER_AUTH_URL).href;
  const cancelUrl = new URL("/billing/cancel", env.BETTER_AUTH_URL).href;

  const body = new URLSearchParams({
    mode: "subscription",
    "line_items[0][price]": priceId,
    "line_items[0][quantity]": "1",
    success_url: successUrl,
    cancel_url: cancelUrl,
  });
  if (options.customerId) body.set("customer", options.customerId);

  const response = await fetch(`${stripeApiBase}/checkout/sessions`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${apiKey}`,
      "content-type": "application/x-www-form-urlencoded",
    },
    body: body.toString(),
  });
  if (!response.ok) {
    throw new Error(`Stripe checkout session creation failed with status ${response.status}.`);
  }
  const parsed = checkoutResponseSchema.safeParse(await response.json());
  if (!parsed.success) {
    throw new Error("Stripe returned an unexpected checkout session payload.");
  }
  return parsed.data;
}

export async function createStripePortalSession(
  env: Env,
  options: { customerId: string; subscriptionId?: string | null; status: "active" | "trialing" | "past_due" },
): Promise<{ id: string; url: string }> {
  const apiKey = assertTestStripeKey(env.STRIPE_SECRET_KEY);
  const returnUrl = new URL("/billing/return", env.BETTER_AUTH_URL).href;

  const body = new URLSearchParams({
    customer: options.customerId,
    return_url: returnUrl,
  });
  // Jump straight into subscription updates for healthy subscriptions; past-due opens the main portal to fix payment.
  if ((options.status === "active" || options.status === "trialing") && options.subscriptionId) {
    body.set("flow_data[type]", "subscription_update");
    body.set("flow_data[subscription_update][subscription]", options.subscriptionId);
  }

  const response = await fetch(`${stripeApiBase}/billing_portal/sessions`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${apiKey}`,
      "content-type": "application/x-www-form-urlencoded",
    },
    body: body.toString(),
  });
  if (!response.ok) {
    throw new Error(`Stripe billing portal session creation failed with status ${response.status}.`);
  }
  const parsed = portalResponseSchema.safeParse(await response.json());
  if (!parsed.success) {
    throw new Error("Stripe returned an unexpected billing portal session payload.");
  }
  return parsed.data;
}

export type ExpireSessionResult = "expired" | "complete";

function stripeErrorMessage(payload: unknown): string {
  if (payload === null || typeof payload !== "object" || !("error" in payload)) return "";
  const err = payload.error;
  return err !== null && typeof err === "object" && "message" in err && typeof err.message === "string"
    ? err.message
    : "";
}

// Expires an older open Checkout session so a company cannot pay twice across two open links.
export async function expireStripeCheckoutSession(
  env: Env,
  sessionId: string,
): Promise<ExpireSessionResult> {
  const apiKey = assertTestStripeKey(env.STRIPE_SECRET_KEY);
  const response = await fetch(`${stripeApiBase}/checkout/sessions/${encodeURIComponent(sessionId)}/expire`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${apiKey}`,
      "content-type": "application/x-www-form-urlencoded",
    },
  });
  const payload: unknown = await response.json().catch(() => null);
  const status = payload !== null && typeof payload === "object" && "status" in payload && typeof payload.status === "string"
    ? payload.status
    : null;
  if (response.ok) {
    return status === "complete" ? "complete" : "expired";
  }
  if (response.status === 400 || response.status === 409) {
    const message = stripeErrorMessage(payload);
    if (status === "complete" || /\bcomplete(d)?\b/i.test(message)) return "complete";
    if (status === "expired" || /\bexpired\b/i.test(message)) return "expired";
  }
  if (response.status === 404) return "expired";
  throw new Error(`Stripe checkout session expiration failed with status ${response.status}.`);
}

async function hmacSha256Hex(secret: string, message: string): Promise<string> {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign("HMAC", key, encoder.encode(message));
  return Array.from(new Uint8Array(signature), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export async function signStripeWebhook(rawBody: string, secret: string, timestamp: number): Promise<string> {
  const digest = await hmacSha256Hex(secret, `${timestamp}.${rawBody}`);
  return `t=${timestamp},v1=${digest}`;
}

export type SignatureCheck = { ok: true; timestamp: number } | { ok: false; reason: string };

// Verifies Stripe's `Stripe-Signature` header over the exact raw body with constant-time comparison and 5-minute tolerance.
export async function verifyStripeSignature(
  rawBody: string,
  header: string | null,
  secret: string,
  nowSeconds = Math.floor(Date.now() / 1000),
): Promise<SignatureCheck> {
  if (!header) return { ok: false, reason: "missing_header" };
  let timestamp: number | null = null;
  const signatures: string[] = [];

  for (const part of header.split(",")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const key = part.slice(0, eq).trim();
    const value = part.slice(eq + 1).trim();
    if (key === "t" && /^\d+$/.test(value)) {
      timestamp = Number(value);
    } else if (key === "v1" && /^[0-9a-f]{64}$/i.test(value)) {
      signatures.push(value.toLowerCase());
    }
  }

  if (timestamp === null || signatures.length === 0) return { ok: false, reason: "malformed_header" };
  if (Math.abs(nowSeconds - timestamp) > stripeWebhookToleranceSeconds) {
    return { ok: false, reason: "timestamp_out_of_tolerance" };
  }

  const expected = await hmacSha256Hex(secret, `${timestamp}.${rawBody}`);
  // Always test every candidate without short-circuiting.
  let matched = false;
  for (const candidate of signatures) {
    if (constantTimeEqual(candidate, expected)) matched = true;
  }
  return matched ? { ok: true, timestamp } : { ok: false, reason: "signature_mismatch" };
}
