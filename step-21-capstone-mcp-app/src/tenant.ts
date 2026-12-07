import type { McpRequestContext } from "@modelcontextprotocol/server";
import { forTenant } from "./database";
import type { Query } from "./database";
import { findMembership } from "./membership";
import type { Role } from "./membership";
import { withSpan } from "./observability";

// Who is calling, for which company. Built only by resolveTenant, never from tool input.
export type Tenant = {
  orgId: string;
  userId: string;
  role: Role;
};

// The company and user IDs come from a verified token. Role is looked up in D1 every time,
// so a removal or demotion takes effect on the next call. Null means "no longer a member".
export async function resolveTenant(env: Env, { orgId, userId }: { orgId: unknown; userId: unknown }): Promise<Tenant | null> {
  if (typeof userId !== "string") return null;
  const membership = await findMembership(env.AUTH_DB, userId, orgId);
  if (!membership) return null;
  return { userId, ...membership };
}

// Runs queries in the company's transaction under forced row-level security.
export function inTenantDatabase<T>(
  env: Env,
  tenant: Pick<Tenant, "orgId">,
  work: (query: Query) => Promise<T>,
): Promise<T> {
  if (!env.HYPERDRIVE) throw new Error("The database binding is missing.");
  return withSpan("db.transaction", {
    "db.system": "postgresql",
    "db.binding": "HYPERDRIVE",
    "tenant.org_id": tenant.orgId,
    "db.role": "stockroom_app",
  }, () => forTenant(env.HYPERDRIVE.connectionString, tenant, work));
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

// Durable Objects that hold one person's state in one company.
export const tenantObjectName = ({ orgId, userId }: Pick<Tenant, "orgId" | "userId">) => name("org", orgId, "user", userId);
