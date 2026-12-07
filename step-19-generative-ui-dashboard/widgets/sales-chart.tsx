import { money } from "./host";
import { Chart } from "./lib";
import type { ChartRow } from "./lib";

export type Sales = { groupBy: "month" | "product" | "customer"; totalRevenue: number; rows: ChartRow[] };

export function SalesChart({ groupBy, totalRevenue, rows }: Sales) {
  return (
    <Chart
      title={rows.length ? `Revenue by ${groupBy}` : undefined}
      subtitle={rows.length ? `Total ${money(totalRevenue)}` : undefined}
      orientation={groupBy === "month" ? "columns" : "bars"}
      categoryLabel={groupBy[0].toUpperCase() + groupBy.slice(1)}
      rows={rows}
      emptyMessage="No sales in this period."
    />
  );
}
