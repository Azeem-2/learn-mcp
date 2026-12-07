import type { McpRequestContext } from "@modelcontextprotocol/server";
import { forTenant, withDatabase } from "./database";
import type { Query, TenantOptions } from "./database";
import { findMembership } from "./membership";
import type { Role } from "./membership";
import { withSpan } from "./observability";

export type PlanId = "free" | "team" | "business";
export type PlanStatus = "active" | "trialing" | "past_due" | "canceled";
export type TenantPlan = {
  id: PlanId;
  name: string;
  monthlyLimit: number;
  monthlyPriceCents: number;
  status: PlanStatus;
  currentPeriodEnd: string | null;
};

export const defaultFreePlan: TenantPlan = {
  id: "free",
  name: "Free",
  monthlyLimit: 500,
  monthlyPriceCents: 0,
  status: "active",
  currentPeriodEnd: null,
};

// Who is calling, for which company. Built only by resolveTenant, never from tool input.
export type Tenant = {
  orgId: string;
  userId: string;
  role: Role;
  tier: "shared" | "enterprise";
  database: string;
  plan?: TenantPlan;
};

// Looks up which database holds a company's data. Used by resolveTenant and background refusal paths.
export async function tenantRoute(env: Env, orgId: string, options?: TenantOptions): Promise<Pick<Tenant, "tier" | "database">> {
  const [route] = await withSpan("db.transaction", {
    "db.system": "postgresql",
    "db.binding": "HYPERDRIVE",
    "tenant.org_id": orgId,
    "db.role": options?.role ?? "stockroom_app",
  }, () => forTenant(env.HYPERDRIVE.connectionString, { orgId }, (query) =>
    query<Pick<Tenant, "tier" | "database">>("SELECT tier, database FROM tenants WHERE org_id = $1", [orgId]), options));
  return route ?? { tier: "shared", database: "HYPERDRIVE" };
}

type PlanRow = {
  id: PlanId;
  name: string;
  monthlyLimit: number;
  monthlyPriceCents: number;
  status: PlanStatus;
  currentPeriodEnd: Date | string | null;
};

function toTenantPlan(row: PlanRow | undefined): TenantPlan {
  if (!row) return defaultFreePlan;
  const active = row.status === "active" || row.status === "trialing";
  const currentPeriodEnd = row.currentPeriodEnd
    ? (row.currentPeriodEnd instanceof Date ? row.currentPeriodEnd : new Date(row.currentPeriodEnd)).toISOString()
    : null;
  if (!active) {
    // Canceled or past-due plans fall back to Free limits immediately until payment recovers.
    return { ...defaultFreePlan, status: row.status, currentPeriodEnd };
  }
  return {
    id: row.id,
    name: row.name,
    monthlyLimit: row.monthlyLimit,
    monthlyPriceCents: row.monthlyPriceCents,
    status: row.status,
    currentPeriodEnd,
  };
}

// The company and user IDs come from a verified token or a TenantEnvelope. Role, tier and plan are looked up
// every time, so a removal, demotion or plan change takes effect on the next call. Null means "no longer a member".
export async function resolveTenant(env: Env, { orgId, userId }: { orgId: unknown; userId: unknown }): Promise<Tenant | null> {
  if (typeof userId !== "string") return null;
  const membership = await findMembership(env.AUTH_DB, userId, orgId);
  if (!membership) return null;
  const { route, plan } = await withSpan("db.transaction", {
    "db.system": "postgresql",
    "db.binding": "HYPERDRIVE",
    "tenant.org_id": membership.orgId,
    "db.role": "stockroom_app",
  }, () => forTenant(env.HYPERDRIVE.connectionString, { orgId: membership.orgId }, async (query) => {
    const [foundRoute] = await query<Pick<Tenant, "tier" | "database">>(
      "SELECT tier, database FROM tenants WHERE org_id = $1",
      [membership.orgId],
    );
    const [foundPlan] = await query<PlanRow>(
      `SELECT p.plan_id AS id, p.name, p.monthly_tool_calls AS "monthlyLimit",
              p.monthly_price_cents AS "monthlyPriceCents", cp.status, cp.current_period_end AS "currentPeriodEnd"
       FROM company_plans AS cp
       JOIN plans AS p USING (plan_id)
       WHERE cp.org_id = $1`,
      [membership.orgId],
    );
    return { route: foundRoute ?? { tier: "shared" as const, database: "HYPERDRIVE" }, plan: toTenantPlan(foundPlan) };
  }));
  return { userId, ...membership, ...route, plan };
}

// Runs billing control-plane queries in the shared database under forced RLS for one company.
export function inBillingDatabase<T>(env: Env, orgId: string, work: (query: Query) => Promise<T>): Promise<T> {
  return withSpan("db.transaction", {
    "db.system": "postgresql",
    "db.binding": "HYPERDRIVE",
    "tenant.org_id": orgId,
    "db.role": "stockroom_app",
  }, () => forTenant(env.HYPERDRIVE.connectionString, { orgId }, work));
}

// Narrow lookup for unauthenticated Stripe webhooks: calls only the SECURITY DEFINER function that returns an org_id.
export async function lookupBillingCompany(
  env: Env,
  ids: { sessionId?: string | null; subscriptionId?: string | null; customerId?: string | null },
): Promise<string | null> {
  const [row] = await withSpan("db.transaction", {
    "db.system": "postgresql",
    "db.binding": "HYPERDRIVE",
    "db.role": "stockroom_app",
  }, () => withDatabase(env.HYPERDRIVE.connectionString, (query) =>
    query<{ org_id: string | null }>(
      "SELECT public.lookup_billing_company($1, $2, $3) AS org_id",
      [ids.sessionId ?? null, ids.subscriptionId ?? null, ids.customerId ?? null],
    )));
  return row?.org_id ?? null;
}

// The tenant router: runs queries in the company's own database, as that company. Tools never know which.
export function inTenantDatabase<T>(
  env: Env,
  tenant: Pick<Tenant, "orgId" | "database">,
  work: (query: Query) => Promise<T>,
  options?: TenantOptions,
): Promise<T> {
  const binding = env[tenant.database as "HYPERDRIVE"] as Hyperdrive | undefined;
  // Never fall back to the shared database: an enterprise company's rows must not land there.
  if (!binding) throw new Error("This company's database binding is missing.");
  return withSpan("db.transaction", {
    "db.system": "postgresql",
    "db.binding": tenant.database,
    "tenant.org_id": tenant.orgId,
    "db.role": options?.role ?? "stockroom_app",
  }, () => forTenant(binding.connectionString, tenant, work, options));
}

export function tenantOf({ authInfo }: McpRequestContext): Tenant {
  const tenant = authInfo?.extra?.tenant as Tenant | undefined;
  if (!tenant) throw new Error("An MCP server was requested without a verified tenant.");
  return tenant;
}

// ":" separates the parts of a name, so no part may contain it.
function name(...parts: string[]) {
  if (!parts.every((part) => /^[\w-]+$/.test(part))) throw new Error("Unexpected character in a tenant name.");
  return parts.join(":");
}

// KV keys and cache entries.
export const tenantKey = ({ orgId }: Pick<Tenant, "orgId">, ...parts: string[]) => name("org", orgId, ...parts);
// Durable Objects that hold one person's state in one company.
export const tenantObjectName = ({ orgId, userId }: Pick<Tenant, "orgId" | "userId">) => name("org", orgId, "user", userId);
// Durable Objects that hold company-wide state, such as webhook subscriptions.
export const tenantCompanyObjectName = ({ orgId }: Pick<Tenant, "orgId">, purpose: string) => name("org", orgId, purpose);
// Durable Object holding one company's monthly usage counter, named strictly from the company ID.
export const tenantUsageObjectName = ({ orgId }: Pick<Tenant, "orgId">) => name("org", orgId);

// Travels with background work. Its handler calls resolveTenant again before touching data.
export type TenantEnvelope = { orgId: string; userId: string; requestId: string };
export const tenantEnvelope = ({ orgId, userId }: Tenant): TenantEnvelope => ({ orgId, userId, requestId: crypto.randomUUID() });
