import { z } from "zod";
import type { Query } from "./database";
import { lines, revenue } from "./questions";

export const groupBySchema = z.enum(["month", "product", "customer"]);
export type GroupBy = z.infer<typeof groupBySchema>;

export const salesRowSchema = z.strictObject({
  name: z.string(),
  orders: z.number(),
  units: z.number(),
  revenue: z.number(),
});
export type SalesRow = z.infer<typeof salesRowSchema>;

export const salesSummarySchema = z.strictObject({
  groupBy: groupBySchema,
  totalRevenue: z.number(),
  rows: z.array(salesRowSchema),
});
export type SalesSummary = z.infer<typeof salesSummarySchema>;

export const kpiMetricSchema = z.enum(["revenue", "orders", "units", "average_order_value", "active_customers"]);
export type KpiMetric = z.infer<typeof kpiMetricSchema>;

export const kpiCardSchema = z.strictObject({
  metric: kpiMetricSchema,
  label: z.string(),
  value: z.number(),
  format: z.enum(["money", "integer", "number"]),
});
export type KpiCard = z.infer<typeof kpiCardSchema>;

const groups: Record<GroupBy, { key: string; order: string }> = {
  // Take the newest 25 months in SQL, then reverse so the chart runs from oldest to newest.
  month: { key: "to_char(order_date, 'YYYY-MM')", order: "name DESC" },
  product: { key: "products.name", order: "revenue DESC, name" },
  customer: { key: "customers.name", order: "revenue DESC, name" },
};

const kpiMeta: Record<KpiMetric, { label: string; format: KpiCard["format"] }> = {
  revenue: { label: "Revenue", format: "money" },
  orders: { label: "Orders", format: "integer" },
  units: { label: "Units sold", format: "number" },
  average_order_value: { label: "Avg order value", format: "money" },
  active_customers: { label: "Active customers", format: "integer" },
};

// Shared by get_sales_summary and show_dashboard so totals and groupings stay identical.
export async function readSalesSummary(
  query: Query,
  orgId: string,
  { groupBy, from, to, customer, product }: { groupBy: GroupBy; from?: string; to?: string; customer?: string; product?: string },
): Promise<SalesSummary> {
  const { key, order } = groups[groupBy];
  const found = await query<SalesRow & { total: number }>(
    `SELECT ${key} AS name, count(DISTINCT order_id)::integer AS orders, sum(item.quantity)::float8 AS units, ${revenue},
      round(sum(sum(item.quantity * item.unit_price)) OVER (), 2)::float8 AS total
      ${lines} AND ($2::date IS NULL OR order_date >= $2) AND ($3::date IS NULL OR order_date <= $3) AND ($4::text IS NULL OR strpos(lower(customers.name), lower($4)) > 0) AND ($5::text IS NULL OR strpos(lower(products.name), lower($5)) > 0)
      GROUP BY 1${groupBy === "customer" ? ", customer_id" : ""} ORDER BY ${order} LIMIT 25`,
    [orgId, from, to, customer ?? null, product ?? null],
  );
  const totalRevenue = Number(found[0]?.total ?? 0);
  const rows: SalesRow[] = found.map(({ total: _, ...row }) => ({
    name: String(row.name),
    orders: Number(row.orders),
    units: Number(row.units),
    revenue: Number(row.revenue),
  }));
  if (groupBy === "month") rows.reverse();
  return { groupBy, totalRevenue, rows };
}

type KpiQueryRow = Record<KpiMetric, number>;

// Computes all requested dashboard KPIs in a single SQL pass over the caller's company.
export async function readSalesKpis(
  query: Query,
  orgId: string,
  { from, to, metrics, customer, product }: { from?: string; to?: string; metrics: readonly KpiMetric[]; customer?: string; product?: string },
): Promise<KpiCard[]> {
  const [row] = await query<KpiQueryRow>(
    `SELECT
      coalesce(round(sum(item.quantity * item.unit_price), 2), 0)::float8 AS revenue,
      count(DISTINCT order_id)::integer AS orders,
      coalesce(sum(item.quantity), 0)::float8 AS units,
      coalesce(round(sum(item.quantity * item.unit_price) / nullif(count(DISTINCT order_id), 0), 2), 0)::float8 AS average_order_value,
      count(DISTINCT customer_id)::integer AS active_customers
      ${lines} AND ($2::date IS NULL OR order_date >= $2) AND ($3::date IS NULL OR order_date <= $3) AND ($4::text IS NULL OR strpos(lower(customers.name), lower($4)) > 0) AND ($5::text IS NULL OR strpos(lower(products.name), lower($5)) > 0)`,
    [orgId, from, to, customer ?? null, product ?? null],
  );
  return metrics.map((metric) => ({
    metric,
    label: kpiMeta[metric].label,
    value: Number(row?.[metric] ?? 0),
    format: kpiMeta[metric].format,
  }));
}
