import { createMcpHandler } from "agents/mcp/server";
import { createExecutionContext, createMessageBatch, getQueueResult, introspectWorkflow, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { copyDemo } from "../scripts/copy-demo";
import { workUsageCharge } from "../src/billing/plans";
import { assertTestStripeKey, BillingConfigError, signStripeWebhook, stripeWebhookToleranceSeconds } from "../src/billing/stripe";
import { companyUsageFor } from "../src/billing/usage";
import { handleStripeWebhook, upsertCompanyPlan } from "../src/billing/webhook";
import { importQueueName } from "../src/imports";
import type { ImportMessage } from "../src/imports";
import worker from "../src/index";
import { createServer } from "../src/server";
import { defaultFreePlan, inBillingDatabase, resolveTenant } from "../src/tenant";
import { userStateFor } from "../src/user-state";
import { callConfirmedTool, callTool, confirmWith, elicitationCapabilities, expectedConfirmationText, mcpRequest, modern, readRpc, rpc } from "./mcp-http";
import type { RpcReply, ToolResult } from "./mcp-http";
import { connect, fetchWorker } from "./oauth";
import type { Person } from "./oauth";
import { sql, urls } from "./sql";

const testStripeKey = "sk_test_mock_key_0000000000000000";
const testWebhookSecret = "whsec_test_mock_secret_000000000000";
const testPriceTeam = "price_test_team_monthly";
const testPriceBusiness = "price_test_business_monthly";
const urlElicitationCaps = { elicitation: { url: {} } };

let ada: Person; // Admin of Company A.
let member: Person; // Plain member of Company A (even with company:admin scope on token).
let ben: Person; // Admin of Company B.

const join = (orgId: string, userId: string, role: string) => env.AUTH_DB
  .prepare("INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)")
  .bind(crypto.randomUUID(), orgId, userId, role, new Date().toISOString()).run();

function billingEnv(overrides: Record<string, unknown> = {}): Env {
  return {
    ...env,
    STRIPE_SECRET_KEY: testStripeKey,
    STRIPE_WEBHOOK_SECRET: testWebhookSecret,
    STRIPE_PRICE_TEAM: testPriceTeam,
    STRIPE_PRICE_BUSINESS: testPriceBusiness,
    CHATGPT_LISTING: "false",
    ...overrides,
  } as unknown as Env;
}

async function resetBillingState(...people: Person[]) {
  for (const person of people) {
    await runInDurableObject(companyUsageFor(env, person), async (instance, state) => {
      instance.now = () => Date.now();
      await state.storage.deleteAll();
    });
    await runInDurableObject(userStateFor(env, person), async (instance, state) => {
      instance.now = () => Date.now();
      await state.storage.deleteAlarm();
      await state.storage.deleteAll();
    });
  }
  const orgIds = [...new Set(people.map((person) => person.orgId))];
  await sql("DELETE FROM stripe_events WHERE org_id = ANY($1::text[])", [orgIds]);
  await sql("DELETE FROM checkout_sessions WHERE org_id = ANY($1::text[])", [orgIds]);
  await sql("DELETE FROM company_plans WHERE org_id = ANY($1::text[])", [orgIds]);
  await sql("DELETE FROM audit_log WHERE org_id = ANY($1::text[])", [orgIds]);
  await sql("DELETE FROM import_rows WHERE org_id = ANY($1::text[])", [orgIds]);
  await sql("DELETE FROM imports WHERE org_id = ANY($1::text[])", [orgIds]);
  await sql("DELETE FROM reports WHERE org_id = ANY($1::text[])", [orgIds]);
}

async function seedUsage(person: Pick<Person, "orgId">, used: number, nowMs = Date.now()) {
  const month = new Date(nowMs).toISOString().slice(0, 7);
  await runInDurableObject(companyUsageFor(env, person), (instance, state) => {
    instance.now = () => nowMs;
    state.storage.sql.exec("CREATE TABLE IF NOT EXISTS monthly_usage (month TEXT PRIMARY KEY, calls INTEGER NOT NULL CHECK (calls >= 0))");
    state.storage.sql.exec("INSERT INTO monthly_usage (month, calls) VALUES (?, ?) ON CONFLICT(month) DO UPDATE SET calls = excluded.calls", month, used);
  });
}

async function rpcWithEnv(
  person: Person,
  customEnv: Env,
  method: string,
  params: Record<string, unknown> = {},
  caps: Record<string, unknown> = {},
): Promise<RpcReply> {
  const tenant = (await resolveTenant(customEnv, person))!;
  const handler = createMcpHandler(() => createServer(customEnv, tenant), { route: "/mcp" });
  const res = await handler.fetch(mcpRequest(person, method, params, modern, 1, caps));
  return readRpc<RpcReply>(res);
}

async function callWithEnv(
  person: Person,
  customEnv: Env,
  name: string,
  args: Record<string, unknown> = {},
  caps: Record<string, unknown> = {},
  extraParams: Record<string, unknown> = {},
) {
  const reply = await rpcWithEnv(person, customEnv, "tools/call", { name, arguments: args, ...extraParams }, caps);
  return reply.result as ToolResult & {
    resultType?: string;
    requestState?: string;
    inputRequests?: Record<string, { method: string; params: Record<string, unknown> }>;
  };
}

async function postSignedWebhook(
  payload: Record<string, unknown>,
  options: { customEnv?: Env; secret?: string; timestamp?: number; rawOverride?: string; signatureOverride?: string | null } = {},
) {
  const rawBody = JSON.stringify(payload);
  const ts = options.timestamp ?? Math.floor(Date.now() / 1000);
  const secret = options.secret ?? testWebhookSecret;
  const sig = options.signatureOverride === undefined
    ? await signStripeWebhook(rawBody, secret, ts)
    : options.signatureOverride;
  const headers = new Headers({ "content-type": "application/json" });
  if (sig !== null) headers.set("stripe-signature", sig);
  const request = new Request("http://localhost/stripe/webhook", {
    method: "POST",
    headers,
    body: options.rawOverride ?? rawBody,
  });
  return handleStripeWebhook(request, options.customEnv ?? billingEnv());
}

type StripeMockCall = { method: string; path: string; body: URLSearchParams };

function mockStripeApi(options: {
  checkoutId?: string;
  checkoutUrl?: string;
  portalId?: string;
  portalUrl?: string;
  onExpire?: (sessionId: string) => Response;
} = {}) {
  const calls: StripeMockCall[] = [];
  let seq = 0;
  const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const target = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const url = new URL(target);
    const body = new URLSearchParams(typeof init?.body === "string" ? init.body : "");
    calls.push({ method: init?.method ?? "GET", path: url.pathname, body });

    if (target === "https://api.stripe.com/v1/checkout/sessions") {
      seq++;
      const id = options.checkoutId ?? `cs_test_session_${seq}`;
      const checkoutUrl = options.checkoutUrl ?? `https://checkout.stripe.com/c/pay/${id}`;
      return Response.json({ id, url: checkoutUrl }, { status: 200 });
    }
    const expireMatch = /^\/v1\/checkout\/sessions\/([^/]+)\/expire$/.exec(url.pathname);
    if (expireMatch) {
      const sessionId = decodeURIComponent(expireMatch[1]);
      if (options.onExpire) return options.onExpire(sessionId);
      return Response.json({ id: sessionId, status: "expired" }, { status: 200 });
    }
    if (target === "https://api.stripe.com/v1/billing_portal/sessions") {
      const id = options.portalId ?? "bps_test_portal_1";
      const portalUrl = options.portalUrl ?? `https://billing.stripe.com/p/session/${id}`;
      return Response.json({ id, url: portalUrl }, { status: 200 });
    }
    throw new Error(`Unexpected outbound fetch in billing test: ${target}`);
  });
  return { spy, calls };
}

function mockStripeCheckout(sessionId = "cs_test_session_1", url = "https://checkout.stripe.com/c/pay/cs_test_session_1") {
  return mockStripeApi({ checkoutId: sessionId, checkoutUrl: url }).spy;
}

beforeAll(async () => {
  [ada, ben] = [await connect("Ada"), await connect("Ben")];
  const rawMember = await connect("Member");
  await join(ada.orgId, rawMember.userId, "member");
  member = await connect("Member", { browser: rawMember.browser, orgId: ada.orgId });
  await copyDemo(urls.owner, ada.orgId);
  await copyDemo(urls.owner, ben.orgId);
});

beforeEach(async () => {
  vi.restoreAllMocks();
  await resetBillingState(ada, member, ben);
});

afterEach(() => vi.restoreAllMocks());

describe("startup without Stripe keys and live-key refusal", () => {
  it("runs without Stripe keys: defaults to Free, get_my_plan works, upgrade_plan says billing isn't set up", async () => {
    const planReply = await callTool(ada, "get_my_plan");
    expect(planReply.isError).not.toBe(true);
    expect(planReply.structuredContent).toMatchObject({
      plan: { id: "free", name: "Free", status: "active", monthlyLimit: defaultFreePlan.monthlyLimit },
      usage: { used: 0, remaining: defaultFreePlan.monthlyLimit },
      billingConfigured: false,
      canUpgrade: false,
    });

    const upgradeReply = await callTool(ada, "upgrade_plan", { plan: "team" });
    expect(upgradeReply.isError).toBe(true);
    expect(upgradeReply.content[0].text).toMatch(/not set up/i);

    const webhookRes = await fetchWorker(new Request("http://localhost/stripe/webhook", { method: "POST", body: "{}" }));
    expect(webhookRes.status).toBe(503);
  });

  it("refuses any non-test Stripe key on upgrade_plan, webhook, and helper", async () => {
    for (const badKey of ["sk_live_12345", "rk_live_12345", "pk_test_12345", "random_key"]) {
      expect(() => assertTestStripeKey(badKey)).toThrow(BillingConfigError);
    }
    expect(assertTestStripeKey("sk_test_ok")).toBe("sk_test_ok");
    expect(assertTestStripeKey("rk_test_ok")).toBe("rk_test_ok");

    const fetchSpy = mockStripeCheckout();
    const liveEnv = billingEnv({ STRIPE_SECRET_KEY: "sk_live_never_allowed" });

    const upgradeReply = await callWithEnv(ada, liveEnv, "upgrade_plan", { plan: "team" });
    expect(upgradeReply.isError).toBe(true);
    expect(upgradeReply.content[0].text).toMatch(/test-mode/i);
    expect(fetchSpy).not.toHaveBeenCalled();

    const webhookRes = await postSignedWebhook({ id: "evt_live", type: "checkout.session.completed", created: 100, data: { object: {} } }, { customEnv: liveEnv });
    expect(webhookRes.status).toBe(500);
  });
});

describe("upgrade_plan authority, Billing Portal, open-session expiry, URL elicitation, and ChatGPT mode", () => {
  it("refuses a plain member trying to upgrade and never calls Stripe or records a session", async () => {
    const fetchSpy = mockStripeCheckout();
    const refused = await callWithEnv(member, billingEnv(), "upgrade_plan", { plan: "team" });
    expect(refused.isError).toBe(true);
    expect(refused.content[0].text).toContain("403 Forbidden");
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(await sql("SELECT * FROM checkout_sessions WHERE org_id = $1", [ada.orgId])).toEqual([]);
  });

  it("returns URL-mode elicitation to Stripe Checkout, plain link fallback, expires older open sessions, and never changes plan before webhook", async () => {
    const bEnv = billingEnv();
    mockStripeCheckout("cs_test_url_1", "https://checkout.stripe.com/c/pay/cs_test_url_1");

    // 1) Client with elicitation.url gets input_required with URL-mode elicitation.
    const first = await callWithEnv(ada, bEnv, "upgrade_plan", { plan: "team" }, urlElicitationCaps);
    expect(first.resultType).toBe("input_required");
    expect(typeof first.requestState).toBe("string");
    expect(first.inputRequests?.checkout).toMatchObject({
      method: "elicitation/create",
      params: { mode: "url", url: "https://checkout.stripe.com/c/pay/cs_test_url_1" },
    });

    // Accepting the URL elicitation returns pending_webhook and STILL leaves the company on Free.
    const afterAccept = await callWithEnv(ada, bEnv, "upgrade_plan", { plan: "team" }, urlElicitationCaps, {
      requestState: first.requestState,
      inputResponses: { checkout: { action: "accept" } },
    });
    expect(afterAccept.isError).not.toBe(true);
    expect(afterAccept.structuredContent).toMatchObject({ plan: "team", status: "pending_webhook" });
    expect((await callWithEnv(ada, bEnv, "get_my_plan")).structuredContent.plan.id).toBe("free");

    // Replaying the spent requestState is refused.
    const replayed = await callWithEnv(ada, bEnv, "upgrade_plan", { plan: "team" }, urlElicitationCaps, {
      requestState: first.requestState,
      inputResponses: { checkout: { action: "accept" } },
    });
    expect(replayed.isError).toBe(true);
    expect(replayed.content[0].text).toMatch(/already used/i);

    // 2) Second upgrade_plan call expires the older open session before creating a new Checkout fallback.
    vi.restoreAllMocks();
    const { calls } = mockStripeApi({ checkoutId: "cs_test_fallback_1", checkoutUrl: "https://checkout.stripe.com/c/pay/cs_test_fallback_1" });
    const fallback = await callWithEnv(ada, bEnv, "upgrade_plan", { plan: "team" }, {});
    expect(fallback.isError).not.toBe(true);
    expect(fallback.structuredContent).toMatchObject({
      plan: "team",
      status: "checkout_created",
      checkoutUrl: "https://checkout.stripe.com/c/pay/cs_test_fallback_1",
    });
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      "POST /v1/checkout/sessions/cs_test_url_1/expire",
      "POST /v1/checkout/sessions",
    ]);
    expect(await sql("SELECT session_id, status FROM checkout_sessions WHERE org_id = $1 ORDER BY created_at ASC", [ada.orgId])).toEqual([
      { session_id: "cs_test_url_1", status: "expired" },
      { session_id: "cs_test_fallback_1", status: "open" },
    ]);
    expect((await callWithEnv(ada, bEnv, "get_my_plan")).structuredContent.plan.id).toBe("free");
  });

  it("refuses to create another Checkout when Stripe says an older open session is already complete", async () => {
    const bEnv = billingEnv();
    mockStripeCheckout("cs_test_in_flight", "https://checkout.stripe.com/c/pay/cs_test_in_flight");
    const first = await callWithEnv(ada, bEnv, "upgrade_plan", { plan: "team" });
    expect(first.isError).not.toBe(true);

    vi.restoreAllMocks();
    const { calls } = mockStripeApi({
      onExpire: () => Response.json(
        { error: { message: "This Checkout Session cannot be expired because it is in 'complete' status." } },
        { status: 400 },
      ),
    });
    const second = await callWithEnv(ada, bEnv, "upgrade_plan", { plan: "team" });
    expect(second.isError).toBe(true);
    expect(second.content[0].text).toMatch(/payment.*being processed/i);
    expect(second.content[0].text).toContain("get_my_plan");
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual(["POST /v1/checkout/sessions/cs_test_in_flight/expire"]);
    expect(await sql("SELECT session_id, status FROM checkout_sessions WHERE org_id = $1", [ada.orgId])).toEqual([
      { session_id: "cs_test_in_flight", status: "open" },
    ]);
  });

  it("opens Stripe Billing Portal instead of a second Checkout when a live subscription exists (active, trialing, past_due)", async () => {
    const bEnv = billingEnv();
    const returnRes = await fetchWorker(new Request("http://localhost/billing/return"));
    expect(returnRes.status).toBe(200);

    // 1) Active Team subscription -> Billing Portal WITH subscription_update flow_data, on both URL elicitation and fallback.
    await sql(
      `INSERT INTO company_plans (org_id, plan_id, status, stripe_customer_id, stripe_subscription_id, last_event_created)
       VALUES ($1, 'team', 'active', 'cus_portal_active', 'sub_portal_active', 100)`,
      [ada.orgId],
    );

    // Plain member is still refused before touching Stripe.
    const memberMock = mockStripeApi();
    const memberRefused = await callWithEnv(member, bEnv, "upgrade_plan", { plan: "business" });
    expect(memberRefused.isError).toBe(true);
    expect(memberRefused.content[0].text).toContain("403 Forbidden");
    expect(memberMock.calls).toEqual([]);

    vi.restoreAllMocks();
    const activeMock = mockStripeApi({ portalId: "bps_test_active", portalUrl: "https://billing.stripe.com/p/session/bps_test_active" });
    const elicited = await callWithEnv(ada, bEnv, "upgrade_plan", { plan: "business" }, urlElicitationCaps);
    expect(elicited.resultType).toBe("input_required");
    expect(elicited.inputRequests?.checkout).toMatchObject({
      method: "elicitation/create",
      params: { mode: "url", url: "https://billing.stripe.com/p/session/bps_test_active" },
    });
    expect(activeMock.calls).toHaveLength(1);
    expect(activeMock.calls[0].path).toBe("/v1/billing_portal/sessions");
    expect(activeMock.calls[0].body.get("customer")).toBe("cus_portal_active");
    expect(activeMock.calls[0].body.get("return_url")).toMatch(/\/billing\/return$/);
    expect(activeMock.calls[0].body.get("flow_data[type]")).toBe("subscription_update");
    expect(activeMock.calls[0].body.get("flow_data[subscription_update][subscription]")).toBe("sub_portal_active");
    expect(await sql("SELECT * FROM checkout_sessions WHERE org_id = $1", [ada.orgId])).toEqual([]);

    // Accepting the portal elicitation leaves plan unchanged until webhook.
    const accepted = await callWithEnv(ada, bEnv, "upgrade_plan", { plan: "business" }, urlElicitationCaps, {
      requestState: elicited.requestState,
      inputResponses: { checkout: { action: "accept" } },
    });
    expect(accepted.isError).not.toBe(true);
    expect(accepted.structuredContent).toMatchObject({ plan: "business", status: "pending_webhook" });
    expect((await callWithEnv(ada, bEnv, "get_my_plan")).structuredContent.plan.id).toBe("team");

    // Fallback without URL elicitation returns portal_created + portalUrl.
    const portalFallback = await callWithEnv(ada, bEnv, "upgrade_plan", { plan: "business" }, {});
    expect(portalFallback.isError).not.toBe(true);
    expect(portalFallback.structuredContent).toMatchObject({
      plan: "business",
      status: "portal_created",
      portalUrl: "https://billing.stripe.com/p/session/bps_test_active",
    });

    // 2) Trialing subscription -> Billing Portal WITH subscription_update flow_data.
    await sql("UPDATE company_plans SET status = 'trialing' WHERE org_id = $1", [ada.orgId]);
    vi.restoreAllMocks();
    const trialMock = mockStripeApi({ portalId: "bps_test_trial", portalUrl: "https://billing.stripe.com/p/session/bps_test_trial" });
    const trialReply = await callWithEnv(ada, bEnv, "upgrade_plan", { plan: "business" });
    expect(trialReply.isError).not.toBe(true);
    expect(trialReply.structuredContent.status).toBe("portal_created");
    expect(trialMock.calls[0].path).toBe("/v1/billing_portal/sessions");
    expect(trialMock.calls[0].body.get("flow_data[type]")).toBe("subscription_update");
    expect(trialMock.calls[0].body.get("flow_data[subscription_update][subscription]")).toBe("sub_portal_active");

    // 3) Past-due subscription -> Billing Portal WITHOUT flow_data so admin can update payment method.
    await sql("UPDATE company_plans SET status = 'past_due' WHERE org_id = $1", [ada.orgId]);
    vi.restoreAllMocks();
    const pastDueMock = mockStripeApi({ portalId: "bps_test_past", portalUrl: "https://billing.stripe.com/p/session/bps_test_past" });
    const pastDueReply = await callWithEnv(ada, bEnv, "upgrade_plan", { plan: "team" });
    expect(pastDueReply.isError).not.toBe(true);
    expect(pastDueReply.structuredContent.status).toBe("portal_created");
    expect(pastDueMock.calls[0].path).toBe("/v1/billing_portal/sessions");
    expect(pastDueMock.calls[0].body.get("customer")).toBe("cus_portal_active");
    expect(pastDueMock.calls[0].body.get("return_url")).toMatch(/\/billing\/return$/);
    expect(pastDueMock.calls[0].body.get("flow_data[type]")).toBeNull();
  });

  it("CHATGPT_LISTING=true omits upgrade_plan completely and removes all prices, upgrade hints, and Stripe links from tools, widgets, and errors", async () => {
    const cgEnv = billingEnv({ CHATGPT_LISTING: "true" });
    const forbidden = /upgrade_plan|stripe|checkout|billing portal|\$29|\$99|\/mo\b|upgrade/i;

    // 1) tools/list does not register upgrade_plan at all, and no tool metadata has prices, upgrade hints, or Stripe links.
    const listed = (await rpcWithEnv(ada, cgEnv, "tools/list")).result as { tools: { name: string; title?: string; description?: string; inputSchema?: unknown; outputSchema?: unknown }[] };
    expect(listed.tools.map((t) => t.name)).not.toContain("upgrade_plan");
    expect(JSON.stringify(listed.tools)).not.toMatch(/upgrade_plan|stripe|checkout|billing portal|\$29|\$99|\/mo\b|upgradeHint|monthlyPriceCents|availablePlans/i);
    for (const tool of listed.tools) {
      expect(`${tool.title ?? ""} ${tool.description ?? ""}`).not.toMatch(forbidden);
    }

    // Calling upgrade_plan fails as unknown tool with no Stripe link, price, or upgrade hint.
    const callUpgrade = await rpcWithEnv(ada, cgEnv, "tools/call", { name: "upgrade_plan", arguments: { plan: "team" } });
    expect(callUpgrade.error || callUpgrade.result?.isError).toBeTruthy();
    expect(JSON.stringify(callUpgrade)).not.toMatch(/stripe|checkout|\$29|\$99/i);

    // 2) get_my_plan response, plan-status widget HTML resource, and rendered PlanStatus have no prices, hints, or Stripe links.
    const planReply = await callWithEnv(ada, cgEnv, "get_my_plan");
    expect(planReply.isError).not.toBe(true);
    expect(planReply.structuredContent.availablePlans).toBeUndefined();
    expect(planReply.structuredContent.plan.monthlyPriceCents).toBeUndefined();
    expect(planReply.structuredContent.upgradeHint).toBeUndefined();
    expect(planReply.structuredContent.canUpgrade).toBe(false);
    expect(planReply.content[0].text).not.toMatch(forbidden);
    expect(JSON.stringify(planReply.structuredContent)).not.toMatch(/upgrade_plan|stripe|checkout|billing portal|\$29|\$99|\/mo\b|upgradeHint|monthlyPriceCents|availablePlans/i);

    const widgetRead = (await rpcWithEnv(ada, cgEnv, "resources/read", { uri: "ui://stockroom/plan-status.html" }))
      .result as { contents: { text: string }[] };
    expect(widgetRead.contents[0].text).not.toMatch(/upgrade_plan|stripe|checkout|\$29|\$99/i);

    // 3) Limits still apply on regular calls and confirmed heavy work, and error text drops prices/hints/Stripe links.
    await seedUsage(ada, defaultFreePlan.monthlyLimit - 5);
    const importOverLimit = await confirmWith(
      (args) => callWithEnv(ada, cgEnv, "bulk_import_orders", args),
      { csv: "customer_id,product_id,quantity,order_date\n1,1,1,2026-12-01" },
    );
    expect(importOverLimit.isError).toBe(true);
    expect(importOverLimit.content[0].text).toContain("Monthly plan limit reached");
    expect(importOverLimit.content[0].text).not.toMatch(forbidden);

    await seedUsage(ada, defaultFreePlan.monthlyLimit);
    const limited = await callWithEnv(ada, cgEnv, "list_catalog");
    expect(limited.isError).toBe(true);
    expect(limited.content[0].text).toContain("Monthly plan limit reached");
    expect(limited.content[0].text).not.toMatch(forbidden);
  });
});

describe("Stripe webhook security, metadata defense, unpaid checkouts, subscription isolation, idempotency, and ordering", () => {
  it("rejects bad signature, old timestamp, changed body, and missing header", async () => {
    const payload = { id: "evt_sig_1", type: "checkout.session.completed", created: 1000, data: { object: { id: "cs_1" } } };
    const now = Math.floor(Date.now() / 1000);

    expect((await postSignedWebhook(payload, { signatureOverride: null })).status).toBe(400);
    expect((await postSignedWebhook(payload, { secret: "whsec_wrong_secret" })).status).toBe(400);
    expect((await postSignedWebhook(payload, { timestamp: now - stripeWebhookToleranceSeconds - 5 })).status).toBe(400);
    expect((await postSignedWebhook(payload, { rawOverride: JSON.stringify({ ...payload, created: 1001 }) })).status).toBe(400);
  });

  it("ignores metadata naming company B when a Checkout session belongs to company A", async () => {
    const bEnv = billingEnv();
    mockStripeCheckout("cs_test_company_a", "https://checkout.stripe.com/c/pay/cs_test_company_a");
    await callWithEnv(ada, bEnv, "upgrade_plan", { plan: "team" });

    // Webhook carries hostile metadata & client_reference_id pointing at Ben (Company B).
    const res = await postSignedWebhook({
      id: "evt_meta_attack_1",
      type: "checkout.session.completed",
      created: 1_700_000_100,
      data: {
        object: {
          id: "cs_test_company_a",
          customer: "cus_company_a",
          subscription: "sub_company_a",
          payment_status: "paid",
          client_reference_id: ben.orgId,
          metadata: { org_id: ben.orgId, orgId: ben.orgId, companyId: ben.orgId },
        },
      },
    }, { customEnv: bEnv });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ received: true, outcome: "applied" });

    // Company A upgraded to Team; Company B stays untouched on Free.
    expect((await callTool(ada, "get_my_plan")).structuredContent.plan.id).toBe("team");
    expect((await callTool(ben, "get_my_plan")).structuredContent.plan.id).toBe("free");
  });

  it("ignores events for another subscription and audits a conflicting completed Checkout without replacing the stored live subscription", async () => {
    const bEnv = billingEnv();
    mockStripeCheckout("cs_live_1", "https://checkout.stripe.com/c/pay/cs_live_1");
    await callWithEnv(ada, bEnv, "upgrade_plan", { plan: "team" });
    await postSignedWebhook({
      id: "evt_live_checkout",
      type: "checkout.session.completed",
      created: 1_700_000_100,
      data: { object: { id: "cs_live_1", customer: "cus_live", subscription: "sub_live", payment_status: "paid" } },
    }, { customEnv: bEnv });
    expect((await callTool(ada, "get_my_plan")).structuredContent.plan).toMatchObject({ id: "team", status: "active" });

    // 1) Cancelling an OLD subscription for the same customer must NOT drop the company to Free.
    const cancelOld = await postSignedWebhook({
      id: "evt_old_sub_deleted",
      type: "customer.subscription.deleted",
      created: 1_700_000_500,
      data: { object: { id: "sub_old", customer: "cus_live" } },
    }, { customEnv: bEnv });
    expect(await cancelOld.json()).toEqual({ received: true, outcome: "other_subscription" });

    // Updating an OLD subscription for the same customer also changes nothing.
    const updateOld = await postSignedWebhook({
      id: "evt_old_sub_updated",
      type: "customer.subscription.updated",
      created: 1_700_000_600,
      data: { object: { id: "sub_old", customer: "cus_live", status: "past_due" } },
    }, { customEnv: bEnv });
    expect(await updateOld.json()).toEqual({ received: true, outcome: "other_subscription" });
    expect((await callTool(ada, "get_my_plan")).structuredContent.plan).toMatchObject({ id: "team", status: "active" });

    // 2) A second Checkout completing while sub_live is live must NOT silently replace it,
    //    must return duplicate_subscription, and must write an audit row with result "error".
    await sql(
      `INSERT INTO checkout_sessions (org_id, session_id, plan_id, created_by, status)
       VALUES ($1, 'cs_conflict_2', 'business', $2, 'open')`,
      [ada.orgId, ada.userId],
    );
    const conflictRes = await postSignedWebhook({
      id: "evt_conflict_checkout",
      type: "checkout.session.completed",
      created: 1_700_000_700,
      data: { object: { id: "cs_conflict_2", customer: "cus_live", subscription: "sub_second", payment_status: "paid" } },
    }, { customEnv: bEnv });
    expect(conflictRes.status).toBe(200);
    expect(await conflictRes.json()).toEqual({ received: true, outcome: "duplicate_subscription" });

    // Stored subscription and plan remain untouched.
    expect(await sql("SELECT plan_id, status, stripe_subscription_id FROM company_plans WHERE org_id = $1", [ada.orgId])).toEqual([
      { plan_id: "team", status: "active", stripe_subscription_id: "sub_live" },
    ]);
    // Admin sees the error row in audit_log.
    const errors = (await callTool(ada, "list_audit_log", { result: "error", tool: "webhook:checkout.session.completed" }))
      .structuredContent.entries as { actor: string; tool: string; result: string }[];
    expect(errors).toEqual(expect.arrayContaining([
      expect.objectContaining({ actor: "service:stripe-webhook", tool: "webhook:checkout.session.completed", result: "error" }),
    ]));
  });

  it("grants paid plans only for paid or no_payment_required checkouts, stores past_due when unpaid, and handles async payment success/failure", async () => {
    const bEnv = billingEnv();

    // 1) Unpaid checkout stores customer + subscription IDs with past_due and keeps Free limits.
    mockStripeCheckout("cs_unpaid_1", "https://checkout.stripe.com/c/pay/cs_unpaid_1");
    await callWithEnv(ada, bEnv, "upgrade_plan", { plan: "team" });
    const unpaidRes = await postSignedWebhook({
      id: "evt_unpaid_1",
      type: "checkout.session.completed",
      created: 1_700_000_100,
      data: { object: { id: "cs_unpaid_1", customer: "cus_async_1", subscription: "sub_async_1", payment_status: "unpaid" } },
    }, { customEnv: bEnv });
    expect(await unpaidRes.json()).toEqual({ received: true, outcome: "applied" });
    expect((await callTool(ada, "get_my_plan")).structuredContent.plan).toMatchObject({
      id: "free",
      status: "past_due",
      monthlyLimit: defaultFreePlan.monthlyLimit,
    });
    expect(await sql("SELECT stripe_customer_id, stripe_subscription_id, status FROM company_plans WHERE org_id = $1", [ada.orgId])).toEqual([
      { stripe_customer_id: "cus_async_1", stripe_subscription_id: "sub_async_1", status: "past_due" },
    ]);

    // Follow-up async_payment_succeeded grants the Team plan.
    const asyncOk = await postSignedWebhook({
      id: "evt_async_ok_1",
      type: "checkout.session.async_payment_succeeded",
      created: 1_700_000_200,
      data: { object: { id: "cs_unpaid_1", customer: "cus_async_1", subscription: "sub_async_1", payment_status: "paid" } },
    }, { customEnv: bEnv });
    expect(await asyncOk.json()).toEqual({ received: true, outcome: "applied" });
    expect((await callTool(ada, "get_my_plan")).structuredContent.plan).toMatchObject({ id: "team", status: "active", monthlyLimit: 5000 });

    // 2) Unpaid checkout followed by async_payment_failed leaves the company on Free (and clears the subscription).
    await resetBillingState(ada, member, ben);
    vi.restoreAllMocks();
    mockStripeCheckout("cs_unpaid_fail", "https://checkout.stripe.com/c/pay/cs_unpaid_fail");
    await callWithEnv(ada, bEnv, "upgrade_plan", { plan: "team" });
    await postSignedWebhook({
      id: "evt_unpaid_fail_1",
      type: "checkout.session.completed",
      created: 1_700_000_100,
      data: { object: { id: "cs_unpaid_fail", customer: "cus_fail_1", subscription: "sub_fail_1", payment_status: "unpaid" } },
    }, { customEnv: bEnv });
    const asyncFail = await postSignedWebhook({
      id: "evt_async_fail_1",
      type: "checkout.session.async_payment_failed",
      created: 1_700_000_200,
      data: { object: { id: "cs_unpaid_fail", customer: "cus_fail_1", subscription: "sub_fail_1" } },
    }, { customEnv: bEnv });
    expect(await asyncFail.json()).toEqual({ received: true, outcome: "applied" });
    expect((await callTool(ada, "get_my_plan")).structuredContent.plan).toMatchObject({ id: "free", status: "canceled", monthlyLimit: defaultFreePlan.monthlyLimit });
    expect(await sql("SELECT stripe_subscription_id FROM company_plans WHERE org_id = $1", [ada.orgId])).toEqual([
      { stripe_subscription_id: null },
    ]);

    // 3) Unpaid checkout followed by customer.subscription.updated (active) also grants the plan.
    await resetBillingState(ada, member, ben);
    vi.restoreAllMocks();
    mockStripeCheckout("cs_unpaid_sub", "https://checkout.stripe.com/c/pay/cs_unpaid_sub");
    await callWithEnv(ada, bEnv, "upgrade_plan", { plan: "business" });
    await postSignedWebhook({
      id: "evt_unpaid_sub_1",
      type: "checkout.session.completed",
      created: 1_700_000_100,
      data: { object: { id: "cs_unpaid_sub", customer: "cus_sub_1", subscription: "sub_sub_1", payment_status: "unpaid" } },
    }, { customEnv: bEnv });
    const subActive = await postSignedWebhook({
      id: "evt_unpaid_sub_active",
      type: "customer.subscription.updated",
      created: 1_700_000_200,
      data: {
        object: {
          id: "sub_sub_1",
          customer: "cus_sub_1",
          status: "active",
          items: { data: [{ price: { id: testPriceBusiness } }] },
        },
      },
    }, { customEnv: bEnv });
    expect(await subActive.json()).toEqual({ received: true, outcome: "applied" });
    expect((await callTool(ada, "get_my_plan")).structuredContent.plan).toMatchObject({ id: "business", status: "active", monthlyLimit: 25000 });

    // 4) payment_status "no_payment_required" (e.g. 100% coupon or trial) grants immediately.
    await resetBillingState(ada, member, ben);
    vi.restoreAllMocks();
    mockStripeCheckout("cs_no_pay_req", "https://checkout.stripe.com/c/pay/cs_no_pay_req");
    await callWithEnv(ada, bEnv, "upgrade_plan", { plan: "team" });
    const noPayRes = await postSignedWebhook({
      id: "evt_no_pay_req",
      type: "checkout.session.completed",
      created: 1_700_000_300,
      data: { object: { id: "cs_no_pay_req", customer: "cus_npr", subscription: "sub_npr", payment_status: "no_payment_required" } },
    }, { customEnv: bEnv });
    expect(await noPayRes.json()).toEqual({ received: true, outcome: "applied" });
    expect((await callTool(ada, "get_my_plan")).structuredContent.plan).toMatchObject({ id: "team", status: "active" });
  });

  it("handles customer.subscription.created, reads items.data[0].current_period_end before subscription root, and ignores invoice.payment_failed", async () => {
    const bEnv = billingEnv();
    // Returning customer already has stripe_customer_id stored (canceled prior sub).
    await sql(
      `INSERT INTO company_plans (org_id, plan_id, status, stripe_customer_id, last_event_created)
       VALUES ($1, 'free', 'canceled', 'cus_fields_1', 100)`,
      [ada.orgId],
    );

    const itemPeriodEnd = 1_800_000_000;
    const rootPeriodEnd = 1_750_000_000;

    // 1) customer.subscription.created prefers items.data[0].current_period_end over root current_period_end.
    const createdRes = await postSignedWebhook({
      id: "evt_sub_created_1",
      type: "customer.subscription.created",
      created: 1_700_000_200,
      data: {
        object: {
          id: "sub_fields_1",
          customer: "cus_fields_1",
          status: "active",
          current_period_end: rootPeriodEnd,
          items: { data: [{ current_period_end: itemPeriodEnd, price: { id: testPriceTeam } }] },
        },
      },
    }, { customEnv: bEnv });
    expect(await createdRes.json()).toEqual({ received: true, outcome: "applied" });
    expect((await callTool(ada, "get_my_plan")).structuredContent.plan).toMatchObject({
      id: "team",
      status: "active",
      currentPeriodEnd: new Date(itemPeriodEnd * 1000).toISOString(),
    });

    // A late "created" event from the same second must not undo the active plan.
    const lateRes = await postSignedWebhook({
      id: "evt_sub_created_late",
      type: "customer.subscription.created",
      created: 1_700_000_200,
      data: { object: { id: "sub_fields_1", customer: "cus_fields_1", status: "incomplete" } },
    }, { customEnv: bEnv });
    expect(await lateRes.json()).toEqual({ received: true, outcome: "stale" });
    expect((await callTool(ada, "get_my_plan")).structuredContent.plan).toMatchObject({ id: "team", status: "active" });

    // 2) Falls back to subscription-level current_period_end when items.data[0].current_period_end is absent.
    const fallbackEnd = 1_820_000_000;
    const updatedRes = await postSignedWebhook({
      id: "evt_sub_updated_root_end",
      type: "customer.subscription.updated",
      created: 1_700_000_300,
      data: {
        object: {
          id: "sub_fields_1",
          customer: "cus_fields_1",
          status: "active",
          current_period_end: fallbackEnd,
          items: { data: [{ price: { id: testPriceBusiness } }] },
        },
      },
    }, { customEnv: bEnv });
    expect(await updatedRes.json()).toEqual({ received: true, outcome: "applied" });
    expect((await callTool(ada, "get_my_plan")).structuredContent.plan).toMatchObject({
      id: "business",
      status: "active",
      currentPeriodEnd: new Date(fallbackEnd * 1000).toISOString(),
    });

    // 3) invoice.payment_failed is removed/ignored; customer.subscription.updated reports past_due instead.
    const invoiceRes = await postSignedWebhook({
      id: "evt_inv_failed_ignored",
      type: "invoice.payment_failed",
      created: 1_700_000_400,
      data: { object: { id: "in_1", subscription: "sub_fields_1", customer: "cus_fields_1" } },
    }, { customEnv: bEnv });
    expect(await invoiceRes.json()).toEqual({ received: true, outcome: "ignored" });
    expect((await callTool(ada, "get_my_plan")).structuredContent.plan).toMatchObject({ id: "business", status: "active" });

    const pastDueRes = await postSignedWebhook({
      id: "evt_sub_past_due",
      type: "customer.subscription.updated",
      created: 1_700_000_500,
      data: {
        object: {
          id: "sub_fields_1",
          customer: "cus_fields_1",
          status: "past_due",
          items: { data: [{ current_period_end: fallbackEnd, price: { id: testPriceBusiness } }] },
        },
      },
    }, { customEnv: bEnv });
    expect(await pastDueRes.json()).toEqual({ received: true, outcome: "applied" });
    expect((await callTool(ada, "get_my_plan")).structuredContent.plan).toMatchObject({ id: "free", status: "past_due" });

    // An unpaid subscription still exists in Stripe, so it stays stored and a second Checkout stays blocked.
    await postSignedWebhook({
      id: "evt_sub_unpaid",
      type: "customer.subscription.updated",
      created: 1_700_000_600,
      data: { object: { id: "sub_fields_1", customer: "cus_fields_1", status: "unpaid" } },
    }, { customEnv: bEnv });
    const [stored] = await sql("SELECT status, stripe_subscription_id FROM company_plans WHERE org_id = $1", [ada.orgId]);
    expect(stored).toEqual({ status: "past_due", stripe_subscription_id: "sub_fields_1" });
  });

  it("processes duplicate events once, ignores older events, and refuses replacing a newer row inside the upsert itself", async () => {
    const bEnv = billingEnv();
    mockStripeCheckout("cs_test_idem_1", "https://checkout.stripe.com/c/pay/cs_test_idem_1");
    await callWithEnv(ada, bEnv, "upgrade_plan", { plan: "team" });

    const checkoutEvent = {
      id: "evt_dup_1",
      type: "checkout.session.completed",
      created: 1_700_000_200,
      data: { object: { id: "cs_test_idem_1", customer: "cus_idem_1", subscription: "sub_idem_1", payment_status: "paid" } },
    };
    const first = await postSignedWebhook(checkoutEvent, { customEnv: bEnv });
    const second = await postSignedWebhook(checkoutEvent, { customEnv: bEnv });
    expect(await first.json()).toEqual({ received: true, outcome: "applied" });
    expect(await second.json()).toEqual({ received: true, outcome: "duplicate" });
    expect(await sql("SELECT count(*)::integer AS n FROM stripe_events WHERE event_id = 'evt_dup_1'")).toEqual([{ n: 1 }]);
    expect(await sql("SELECT count(*)::integer AS n FROM audit_log WHERE org_id = $1 AND tool = 'webhook:checkout.session.completed'", [ada.orgId]))
      .toEqual([{ n: 1 }]);

    // Newer event upgrades to Business (created = 2000).
    const newerRes = await postSignedWebhook({
      id: "evt_newer_business",
      type: "customer.subscription.updated",
      created: 1_700_002_000,
      data: {
        object: {
          id: "sub_idem_1",
          customer: "cus_idem_1",
          status: "active",
          items: { data: [{ price: { id: testPriceBusiness } }] },
        },
      },
    }, { customEnv: bEnv });
    expect(await newerRes.json()).toEqual({ received: true, outcome: "applied" });
    expect((await callTool(ada, "get_my_plan")).structuredContent.plan.id).toBe("business");

    // Older cancellation event (created = 1500 < 2000) arrives late and must NOT undo Business.
    const olderRes = await postSignedWebhook({
      id: "evt_older_cancel",
      type: "customer.subscription.deleted",
      created: 1_700_001_500,
      data: { object: { id: "sub_idem_1", customer: "cus_idem_1" } },
    }, { customEnv: bEnv });
    expect(await olderRes.json()).toEqual({ received: true, outcome: "stale" });
    expect((await callTool(ada, "get_my_plan")).structuredContent.plan).toMatchObject({ id: "business", status: "active" });

    // Simulate two concurrent first events racing when FOR UPDATE saw no row:
    // the newer row (2000) committed first, then the older upsert (1000) runs without a prior SELECT FOR UPDATE.
    const replaced = await inBillingDatabase(bEnv, ada.orgId, (query) => upsertCompanyPlan(query, {
      orgId: ada.orgId,
      planId: "team",
      status: "active",
      customerId: "cus_idem_1",
      subscriptionId: "sub_idem_1",
      expectedSubscriptionId: "sub_idem_1",
      currentPeriodEnd: null,
      eventCreated: 1_700_001_000,
    }));
    expect(replaced).toBe(false);
    expect(await sql("SELECT plan_id, last_event_created::integer AS last_event_created FROM company_plans WHERE org_id = $1", [ada.orgId])).toEqual([
      { plan_id: "business", last_event_created: 1_700_002_000 },
    ]);
  });
});

describe("monthly usage limits, concurrency, rollover, isolation, and fail-closed", () => {
  it("caps 20 simultaneous calls at the limit, keeps get_my_plan and upgrade_plan working, rolls over next month, isolates companies, and fails closed", async () => {
    const startMs = Date.UTC(2026, 11, 15, 12, 0, 0); // 2026-12
    await seedUsage(ada, defaultFreePlan.monthlyLimit - 5, startMs);
    await seedUsage(ben, 0, startMs);

    // 20 simultaneous tool calls with only 5 calls remaining -> exactly 5 succeed, 15 refused.
    const results = await Promise.all(
      Array.from({ length: 20 }, () => callWithEnv(ada, billingEnv(), "view_draft")),
    );
    const ok = results.filter((r) => !r.isError);
    const blocked = results.filter((r) => r.isError);
    expect(ok).toHaveLength(5);
    expect(blocked).toHaveLength(15);
    for (const r of blocked) {
      expect(r.content[0].text).toContain("Monthly plan limit reached");
      expect(r.content[0].text).toContain("upgrade_plan");
    }

    // Exact count is at the limit (never exceeded).
    const atLimit = await callWithEnv(ada, billingEnv(), "get_my_plan");
    expect(atLimit.isError).not.toBe(true);
    expect(atLimit.structuredContent.usage).toMatchObject({
      month: "2026-12",
      used: defaultFreePlan.monthlyLimit,
      remaining: 0,
    });

    // upgrade_plan still works when at the limit.
    mockStripeCheckout("cs_test_at_limit", "https://checkout.stripe.com/c/pay/cs_test_at_limit");
    const upgradeAtLimit = await callWithEnv(ada, billingEnv(), "upgrade_plan", { plan: "team" });
    expect(upgradeAtLimit.isError).not.toBe(true);
    expect(upgradeAtLimit.structuredContent.status).toBe("checkout_created");

    // Company B is completely isolated from Company A's exhausted quota.
    expect((await callWithEnv(ben, billingEnv(), "view_draft")).isError).not.toBe(true);
    expect((await callWithEnv(ben, billingEnv(), "get_my_plan")).structuredContent.usage.used).toBe(1);

    // Month rollover (2027-01): Company A's counter resets and calls succeed again.
    const nextMonthMs = Date.UTC(2027, 0, 1, 0, 0, 1);
    await runInDurableObject(companyUsageFor(env, ada), (instance) => { instance.now = () => nextMonthMs; });
    expect((await callWithEnv(ada, billingEnv(), "view_draft")).isError).not.toBe(true);
    expect((await callWithEnv(ada, billingEnv(), "get_my_plan")).structuredContent.usage).toMatchObject({ month: "2027-01", used: 1 });

    // Fail closed when COMPANY_USAGE DO cannot be reached.
    vi.spyOn(console, "error").mockImplementation(() => {});
    const brokenUsageEnv: Env = {
      ...billingEnv(),
      COMPANY_USAGE: {
        idFromName: () => { throw new Error("usage DO down"); },
        get: () => { throw new Error("usage DO down"); },
      } as unknown as Env["COMPANY_USAGE"],
    };
    const failClosed = await callWithEnv(ada, brokenUsageEnv, "view_draft");
    expect(failClosed.isError).toBe(true);
    expect(failClosed.content[0].text).toMatch(/monthly usage/i);
  });
});

describe("costly-action confirmation, confirmed usage counting, and cancellation stopping queued work", () => {
  it("confirms and counts exact usage for imports and multi-year reports once right before work starts, and refuses without starting when it does not fit", async () => {
    const reportCharge = workUsageCharge({ kind: "report", years: 2 }, defaultFreePlan);
    const importCharge = workUsageCharge({ kind: "import", batches: 1 }, defaultFreePlan);
    expect(reportCharge).toMatchObject({ calls: 50, additionalCalls: 49 });
    expect(importCharge).toMatchObject({ calls: 10, additionalCalls: 9 });

    // 1) Multi-year report confirmation (form elicitation + fallback) states the exact share from workUsageCharge.
    const reportElicit = (await rpc(ada, "tools/call", {
      name: "generate_sales_report",
      arguments: { fromYear: 2025, toYear: 2026 },
    }, modern, 1, elicitationCapabilities)).result;
    expect(reportElicit.resultType).toBe("input_required");
    expect(reportElicit.inputRequests.confirm.params.message).toContain(reportCharge.shareText);

    const reportFallback = await callTool(ada, "generate_sales_report", { fromYear: 2025, toYear: 2026 });
    expect(reportFallback.structuredContent.confirmationRequired).toBe(true);
    expect(reportFallback.structuredContent.summary).toContain(reportCharge.shareText);

    // Unconfirmed calls counted only 1 each (2 total), NOT 50.
    expect((await callTool(ada, "get_my_plan")).structuredContent.usage.used).toBe(2);

    // 2) Bulk import confirmation states the exact share from workUsageCharge.
    const importElicit = (await rpc(ada, "tools/call", {
      name: "bulk_import_orders",
      arguments: { csv: "customer_id,product_id,quantity,order_date\n1,1,1,2026-12-01" },
    }, modern, 2, elicitationCapabilities)).result;
    expect(importElicit.resultType).toBe("input_required");
    expect(importElicit.inputRequests.confirm.params.message).toContain(importCharge.shareText);

    // 3) Confirmed 2-batch bulk import (20 calls) counts 20 on the start call (1 from guardTools + 19 reserved).
    await seedUsage(ada, 0);
    const sent: ImportMessage[] = [];
    const ORDER_IMPORTS = {
      send: async (body: ImportMessage) => { sent.push(body); },
      sendBatch: async (items: Iterable<{ body: ImportMessage }>) => { for (const item of items) sent.push(item.body); },
    } as unknown as Queue<ImportMessage>;
    const rows55 = Array.from({ length: 55 }, () => "1,1,1,2026-12-01");
    const csv55 = `customer_id,product_id,quantity,order_date\n${rows55.join("\n")}`;
    const runImport = (args: Record<string, unknown>) => callWithEnv(ada, billingEnv({ ORDER_IMPORTS }), "bulk_import_orders", args);
    const firstImportPrompt = await runImport({ csv: csv55 });
    expect(firstImportPrompt.structuredContent.confirmationRequired).toBe(true);
    expect((await callTool(ada, "get_my_plan")).structuredContent.usage.used).toBe(1);

    const confirmedImport = await runImport({
      csv: csv55,
      confirmationToken: firstImportPrompt.structuredContent.confirmationToken,
      confirmationText: "import",
    });
    expect(confirmedImport.isError).not.toBe(true);
    expect(sent).toHaveLength(2);
    // 1 (prompt call) + 20 (1 + 19 on confirmed start call) = 21 total.
    expect((await callTool(ada, "get_my_plan")).structuredContent.usage.used).toBe(21);

    // 4) Refuses bulk import and starts NOTHING when confirmed cost (20) does not fit in remaining calls (15).
    sent.length = 0;
    await sql("DELETE FROM imports WHERE org_id = $1", [ada.orgId]);
    await seedUsage(ada, defaultFreePlan.monthlyLimit - 15);
    const overLimitImport = await confirmWith(runImport, { csv: csv55 });
    expect(overLimitImport.isError).toBe(true);
    expect(overLimitImport.content[0].text).toContain("Monthly plan limit reached");
    expect(sent).toHaveLength(0);
    expect(await sql("SELECT * FROM imports WHERE org_id = $1", [ada.orgId])).toEqual([]);

    // 5) Confirmed 2-year report (50 calls) counts 50 on the start call (1 + 49).
    await seedUsage(ada, 0);
    await using workflow = await introspectWorkflow(env.SALES_REPORTS);
    const reportPrompt = await callTool(ada, "generate_sales_report", { fromYear: 2025, toYear: 2026 });
    expect((await callTool(ada, "get_my_plan")).structuredContent.usage.used).toBe(1);
    const startedReport = await callTool(ada, "generate_sales_report", {
      fromYear: 2025,
      toYear: 2026,
      confirmationToken: reportPrompt.structuredContent.confirmationToken,
      confirmationText: expectedConfirmationText(reportPrompt.structuredContent.prompt),
    });
    expect(startedReport.isError).not.toBe(true);
    expect((await callTool(ada, "get_my_plan")).structuredContent.usage.used).toBe(51);
    const [startedInstance] = await workflow.get();
    await startedInstance.waitForStepResult({ name: "count-orders" });
    await callTool(ada, "confirm_sales_report", { runId: startedReport.structuredContent.runId, confirm: false });
    await startedInstance.waitForStatus("complete");

    // 6) Refuses multi-year report and starts NOTHING when confirmed cost (50) does not fit in remaining calls (20).
    await sql("DELETE FROM reports WHERE org_id = $1", [ada.orgId]);
    await seedUsage(ada, defaultFreePlan.monthlyLimit - 20);
    const overLimitReport = await callConfirmedTool(ada, "generate_sales_report", { fromYear: 2025, toYear: 2026 });
    expect(overLimitReport.isError).toBe(true);
    expect(overLimitReport.content[0].text).toContain("Monthly plan limit reached");
    expect(await sql("SELECT * FROM reports WHERE org_id = $1", [ada.orgId])).toEqual([]);
  });

  it("stops a queued bulk import and a running sales report when the company's paid plan is cancelled mid-run", async () => {
    const bEnv = billingEnv();
    // Upgrade Company A to Team via Checkout + verified Stripe webhook.
    mockStripeCheckout("cs_test_cancel_flow", "https://checkout.stripe.com/c/pay/cs_test_cancel_flow");
    await callWithEnv(ada, bEnv, "upgrade_plan", { plan: "team" });
    await postSignedWebhook({
      id: "evt_upgrade_for_cancel",
      type: "checkout.session.completed",
      created: 1_700_003_000,
      data: { object: { id: "cs_test_cancel_flow", customer: "cus_cancel_flow", subscription: "sub_cancel_flow", payment_status: "paid" } },
    }, { customEnv: bEnv });
    expect((await callTool(ada, "get_my_plan")).structuredContent.plan.id).toBe("team");

    // 1) Queue a 2-batch bulk import (55 rows) on Team.
    const sent: ImportMessage[] = [];
    const ORDER_IMPORTS = {
      send: async (body: ImportMessage) => { sent.push(body); },
      sendBatch: async (items: Iterable<{ body: ImportMessage }>) => { for (const item of items) sent.push(item.body); },
    } as unknown as Queue<ImportMessage>;
    const teamTenant = (await resolveTenant(bEnv, ada))!;
    const rows = Array.from({ length: 55 }, () => "1,1,1,2026-12-01");
    const importStarted = await confirmWith(async (args) => {
      const res = await createMcpHandler(() => createServer({ ...bEnv, ORDER_IMPORTS }, teamTenant), { route: "/mcp" })
        .fetch(mcpRequest(ada, "tools/call", { name: "bulk_import_orders", arguments: args }));
      return (await res.json<{ result: ToolResult }>()).result;
    }, { csv: `customer_id,product_id,quantity,order_date\n${rows.join("\n")}` });
    expect(importStarted.isError).not.toBe(true);
    const { importId } = importStarted.structuredContent;
    expect(sent).toHaveLength(2);

    // Batch 1 processes normally while Team is active.
    const batch1 = createMessageBatch(importQueueName, [{ id: "b1", timestamp: new Date(), attempts: 1, body: sent[0] }]);
    const ctx1 = createExecutionContext();
    await worker.queue(batch1, bEnv);
    await getQueueResult(batch1, ctx1);
    expect((await callTool(ada, "get_import_status", { importId })).structuredContent.doneRows).toBe(50);

    // Also start a sales report Workflow on Team and pause it before publish.
    await using workflow = await introspectWorkflow(env.SALES_REPORTS);
    const reportStarted = await callTool(ada, "start_sales_report", { year: 2026 });
    const { runId } = reportStarted.structuredContent;
    const [instance] = await workflow.get();
    await instance.waitForStepResult({ name: "save-report" });
    const handle = await env.SALES_REPORTS.get(runId);
    await handle.pause();
    await instance.waitForStatus("paused");
    expect((await callConfirmedTool(ada, "approve_report", { runId })).isError).not.toBe(true);

    // Stripe cancels the Team subscription via webhook.
    const cancelRes = await postSignedWebhook({
      id: "evt_sub_deleted_mid_run",
      type: "customer.subscription.deleted",
      created: 1_700_004_000,
      data: { object: { id: "sub_cancel_flow", customer: "cus_cancel_flow" } },
    }, { customEnv: bEnv });
    expect(await cancelRes.json()).toEqual({ received: true, outcome: "applied" });

    // Batch 2 of the import stops at its run-time check and imports zero additional rows.
    const batch2 = createMessageBatch(importQueueName, [{ id: "b2", timestamp: new Date(), attempts: 1, body: sent[1] }]);
    const ctx2 = createExecutionContext();
    await worker.queue(batch2, bEnv);
    await getQueueResult(batch2, ctx2);
    const importAfter = (await callTool(ada, "get_import_status", { importId })).structuredContent;
    expect(importAfter).toMatchObject({ status: "refused", finished: true, doneRows: 50, failedRows: 0 });
    expect(importAfter.reason).toMatch(/plan was cancelled/i);

    // Resumed sales report stops at publish instead of finishing on the cancelled plan.
    await handle.resume();
    await instance.waitForStatus("complete");
    const reportAfter = (await callTool(ada, "get_report_status", { runId })).structuredContent;
    expect(reportAfter).toMatchObject({ status: "refused", currentStep: "publish", approvedBy: null });
    expect(reportAfter.reason).toMatch(/plan was cancelled/i);
  });
});
