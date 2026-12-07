// Creates Stockroom's Stripe test-mode products and monthly prices (idempotently via lookup_key).
// Run by hand only: node --env-file=.dev.vars scripts/stripe-setup.ts
const stripeApiBase = "https://api.stripe.com/v1";

type PlanSpec = {
  envVar: "STRIPE_PRICE_TEAM" | "STRIPE_PRICE_BUSINESS";
  lookupKey: string;
  productName: string;
  description: string;
  unitAmountCents: number;
};

const plans: readonly PlanSpec[] = [
  {
    envVar: "STRIPE_PRICE_TEAM",
    lookupKey: "stockroom_team_monthly",
    productName: "Stockroom Sales Assistant — Team",
    description: "5,000 MCP tool calls per company per month.",
    unitAmountCents: 2900,
  },
  {
    envVar: "STRIPE_PRICE_BUSINESS",
    lookupKey: "stockroom_business_monthly",
    productName: "Stockroom Sales Assistant — Business",
    description: "25,000 MCP tool calls per company per month.",
    unitAmountCents: 9900,
  },
];

function requireTestKey(key: string | undefined): string {
  const trimmed = key?.trim() ?? "";
  if (!trimmed) throw new Error("Set STRIPE_SECRET_KEY (test mode: sk_test_... or rk_test_...) before running this script.");
  if (!trimmed.startsWith("sk_test_") && !trimmed.startsWith("rk_test_")) {
    throw new Error("Refusing to run with a non-test key. Only sk_test_ or rk_test_ Stripe keys are allowed.");
  }
  return trimmed;
}

async function stripeRequest<T>(apiKey: string, method: "GET" | "POST", path: string, params?: Record<string, string>): Promise<T> {
  const url = method === "GET" && params
    ? `${stripeApiBase}${path}?${new URLSearchParams(params).toString()}`
    : `${stripeApiBase}${path}`;
  const response = await fetch(url, {
    method,
    headers: {
      authorization: `Bearer ${apiKey}`,
      ...(method === "POST" ? { "content-type": "application/x-www-form-urlencoded" } : {}),
    },
    ...(method === "POST" && params ? { body: new URLSearchParams(params).toString() } : {}),
  });
  if (!response.ok) {
    throw new Error(`Stripe API ${method} ${path} failed with HTTP ${response.status}.`);
  }
  return response.json() as Promise<T>;
}

async function ensurePrice(apiKey: string, plan: PlanSpec): Promise<string> {
  const existing = await stripeRequest<{ data: { id: string; active: boolean }[] }>(
    apiKey,
    "GET",
    "/prices",
    { "lookup_keys[0]": plan.lookupKey, active: "true", limit: "1" },
  );
  if (existing.data[0]?.id) return existing.data[0].id;

  const product = await stripeRequest<{ id: string }>(apiKey, "POST", "/products", {
    name: plan.productName,
    description: plan.description,
  });
  const price = await stripeRequest<{ id: string }>(apiKey, "POST", "/prices", {
    product: product.id,
    currency: "usd",
    unit_amount: String(plan.unitAmountCents),
    "recurring[interval]": "month",
    lookup_key: plan.lookupKey,
  });
  return price.id;
}

async function main() {
  const apiKey = requireTestKey(process.env.STRIPE_SECRET_KEY);
  const created: Record<string, string> = {};
  for (const plan of plans) {
    created[plan.envVar] = await ensurePrice(apiKey, plan);
  }
  console.log("Stripe test-mode prices ready:");
  for (const [envVar, priceId] of Object.entries(created)) {
    console.log(`  ${envVar}=${priceId}`);
  }
  console.log("\nAdd these price IDs to .dev.vars (local) and wrangler.jsonc vars (staging/production).");
  console.log("Never commit STRIPE_SECRET_KEY or STRIPE_WEBHOOK_SECRET — set them with `wrangler secret put`.");
}

if (process.argv[1]?.endsWith("stripe-setup.ts")) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
