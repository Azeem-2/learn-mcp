import { z } from "zod";
import type { Query } from "./database";

export const settingsSchema = z.strictObject({
  currency: z.string().regex(/^[A-Z]{3}$/).describe("ISO 4217 code, such as USD, GBP, or EUR"),
  lowStockBufferPercent: z.int().min(0).max(100).describe("Extra percentage above reorder_point before flagging low stock"),
  defaultLeadTimeDays: z.int().min(1).max(365).describe("Fallback supplier lead time in days"),
});
export type Settings = z.infer<typeof settingsSchema>;

const columns = `currency, low_stock_buffer_percent AS "lowStockBufferPercent", default_lead_time_days AS "defaultLeadTimeDays"`;

export const defaultSettings: Settings = {
  currency: "USD",
  lowStockBufferPercent: 0,
  defaultLeadTimeDays: 7,
};

export async function getSettings(query: Query, orgId: string): Promise<Settings> {
  const [saved] = await query<Settings>(`SELECT ${columns} FROM company_settings WHERE org_id = $1`, [orgId]);
  return saved ?? defaultSettings;
}

export async function updateSettings(query: Query, orgId: string, change: Partial<Settings>): Promise<Settings> {
  await query("INSERT INTO company_settings (org_id) VALUES ($1) ON CONFLICT DO NOTHING", [orgId]);
  const [saved] = await query<Settings>(
    `UPDATE company_settings
     SET currency = coalesce($2, currency),
         low_stock_buffer_percent = coalesce($3, low_stock_buffer_percent),
         default_lead_time_days = coalesce($4, default_lead_time_days)
     WHERE org_id = $1
     RETURNING ${columns}`,
    [orgId, change.currency ?? null, change.lowStockBufferPercent ?? null, change.defaultLeadTimeDays ?? null],
  );
  return saved;
}
