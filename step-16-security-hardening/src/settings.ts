import { z } from "zod";
import { inTenantDatabase, tenantKey } from "./tenant";
import type { Tenant } from "./tenant";

export const settingsSchema = z.strictObject({
  currency: z.string().regex(/^[A-Z]{3}$/).describe("ISO 4217 code, such as USD or PKR"),
  fiscalYearStartMonth: z.int().min(1).max(12),
  salesThreshold: z.number().min(0.01).max(9_999_999_999),
});
export type Settings = z.infer<typeof settingsSchema>;

const columns = `currency, fiscal_year_start_month AS "fiscalYearStartMonth", sales_threshold::float8 AS "salesThreshold"`;

export async function getSettings(env: Env, tenant: Tenant): Promise<Settings> {
  const key = tenantKey(tenant, "settings");
  // The cache only saves time. If KV is down or over its daily limit, the database still answers.
  const cached = settingsSchema.safeParse(await env.CACHE.get(key, "json").catch(() => null));
  if (cached.success) return cached.data;
  const [saved] = await inTenantDatabase(env, tenant, (query) => query<Settings>(`SELECT ${columns} FROM company_settings WHERE org_id = $1`, [tenant.orgId]));
  const settings = saved ?? { currency: "USD", fiscalYearStartMonth: 1, salesThreshold: 10_000 };
  // KV can serve an old copy for up to a minute, so nothing that needs exact settings reads them from here.
  await env.CACHE.put(key, JSON.stringify(settings), { expirationTtl: 60 }).catch(() => {});
  return settings;
}

export async function updateSettings(env: Env, tenant: Tenant, change: Partial<Settings>): Promise<Settings> {
  const [saved] = await inTenantDatabase(env, tenant, async (query) => {
    await query("INSERT INTO company_settings (org_id) VALUES ($1) ON CONFLICT DO NOTHING", [tenant.orgId]);
    return query<Settings>(`UPDATE company_settings SET currency = coalesce($2, currency),
      fiscal_year_start_month = coalesce($3, fiscal_year_start_month), sales_threshold = coalesce($4, sales_threshold)
      WHERE org_id = $1 RETURNING ${columns}`, [tenant.orgId, change.currency, change.fiscalYearStartMonth, change.salesThreshold]);
  });
  await env.CACHE.delete(tenantKey(tenant, "settings")).catch(() => {});
  return saved;
}
