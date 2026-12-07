import type { App } from "@modelcontextprotocol/ext-apps/react";
import { useState } from "react";
import { callTool, money, safeText } from "./host";
import { Chart, DataTable, KpiCards } from "./lib";
import type { ChartRow, TableColumn } from "./lib";
import { stockColumns } from "./stock-table";
import type { StockRow } from "./stock-table";

export type KpiMetric = "total_skus" | "low_stock_skus" | "stock_value" | "open_pos" | "pending_approval_pos";
export type KpiCard = { metric: KpiMetric; label: string; value: number; format: "money" | "integer" };
export type PoStatus = "submitted" | "approved" | "received" | "cancelled";
export type PoSummaryRow = {
  poId: number;
  status: PoStatus;
  supplierId: number;
  supplierName: string;
  locationId: number;
  locationCode: string;
  lineCount: number;
  totalCost: number;
  submittedAt: string;
};

export type DashboardSection =
  | { kind: "kpis"; title: string; metrics: KpiMetric[]; items?: KpiCard[]; error?: string }
  | { kind: "category_chart"; title: string; totalValue?: number; rows?: ChartRow[]; error?: string }
  | { kind: "stock_table"; title: string; filters: { lowStockOnly: boolean; category?: string; limit: number }; items?: StockRow[]; nextCursor?: string | null; error?: string }
  | { kind: "po_table"; title: string; filters: { status?: PoStatus; limit: number }; orders?: PoSummaryRow[]; nextCursor?: string | null; error?: string };

export type DashboardData = {
  title: string;
  sections: DashboardSection[];
};

const poColumns: TableColumn<PoSummaryRow>[] = [
  { key: "poId", label: "PO #", nowrap: true, render: (row) => `#${row.poId}` },
  { key: "supplier", label: "Supplier", render: (row) => safeText(row.supplierName) },
  { key: "loc", label: "Warehouse", nowrap: true, render: (row) => safeText(row.locationCode) },
  { key: "status", label: "Status", nowrap: true, render: (row) => safeText(row.status) },
  { key: "lines", label: "Lines", align: "right", render: (row) => row.lineCount },
  { key: "total", label: "Total", align: "right", render: (row) => money(row.totalCost) },
];

export function formatKpiValue(card: KpiCard): string {
  return card.format === "money" ? money(card.value) : Math.round(card.value).toLocaleString();
}

export function buildDashboardArgs(
  data: DashboardData,
  overrides: { stockLowOnly?: { index: number; lowStockOnly: boolean }; poStatus?: { index: number; status?: PoStatus } } = {},
): Record<string, unknown> {
  const sections = data.sections.map((section, index) => {
    if (section.kind === "kpis") return { kind: "kpis", title: section.title, metrics: section.metrics };
    if (section.kind === "category_chart") return { kind: "category_chart", title: section.title };
    if (section.kind === "stock_table") {
      const lowStockOnly = overrides.stockLowOnly?.index === index ? overrides.stockLowOnly.lowStockOnly : section.filters.lowStockOnly;
      return {
        kind: "stock_table",
        title: section.title,
        lowStockOnly,
        ...(section.filters.category ? { category: section.filters.category } : {}),
        limit: section.filters.limit,
      };
    }
    const status = overrides.poStatus?.index === index ? overrides.poStatus.status : section.filters.status;
    return {
      kind: "po_table",
      title: section.title,
      ...(status ? { status } : {}),
      limit: section.filters.limit,
    };
  });
  return { title: data.title, sections };
}

export async function toggleDashboardLowStock(app: App, current: DashboardData, index: number, lowStockOnly: boolean) {
  const reply = await callTool<DashboardData>(app, "show_inventory_dashboard", buildDashboardArgs(current, { stockLowOnly: { index, lowStockOnly } }));
  if (reply.data) {
    await app.updateModelContext({
      content: [{ type: "text", text: `The user changed the stock table in "${current.title}" to ${lowStockOnly ? "low stock only" : "all stock"}.` }],
    }).catch(() => {});
  }
  return reply;
}

export async function changePoSectionStatus(app: App, current: DashboardData, index: number, status?: PoStatus) {
  const reply = await callTool<DashboardData>(app, "show_inventory_dashboard", buildDashboardArgs(current, { poStatus: { index, status } }));
  if (reply.data) {
    await app.updateModelContext({
      content: [{ type: "text", text: `The user filtered purchase orders in "${current.title}" to ${status ?? "all statuses"}.` }],
    }).catch(() => {});
  }
  return reply;
}

export function InventoryDashboard({ first, app }: { first: DashboardData; app: App }) {
  const [board, setBoard] = useState(first);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string>();

  async function runUpdate(work: () => Promise<{ data?: DashboardData; problem?: string }>) {
    setBusy(true);
    setProblem(undefined);
    const reply = await work();
    if (reply.data) setBoard(reply.data);
    setProblem(reply.problem);
    setBusy(false);
  }

  return (
    <div className="dashboard">
      <header className="dashboard-head">
        <h1>{safeText(board.title)}</h1>
      </header>
      {problem && <p className="problem" role="alert">{safeText(problem)}</p>}
      <div className="dashboard-sections">
        {board.sections.map((section, index) => {
          if (section.kind === "kpis") {
            return (
              <KpiCards
                key={index}
                title={section.title}
                headingLevel="h2"
                framed
                error={section.error}
                items={(section.items ?? []).map((card) => ({ id: card.metric, label: card.label, value: formatKpiValue(card) }))}
              />
            );
          }
          if (section.kind === "category_chart") {
            return (
              <Chart
                key={index}
                title={section.title}
                subtitle={section.error ? undefined : `Total stock value ${money(section.totalValue ?? 0)}`}
                headingLevel="h2"
                framed
                error={section.error}
                categoryLabel="Category"
                rows={section.rows ?? []}
              />
            );
          }
          if (section.kind === "stock_table") {
            return (
              <DataTable
                key={index}
                title={section.title}
                headingLevel="h2"
                framed
                error={section.error}
                columns={stockColumns}
                rows={section.items ?? []}
                rowKey={(row) => row.productId}
                emptyMessage="No stock items match."
                headerRight={
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void runUpdate(() => toggleDashboardLowStock(app, board, index, !section.filters.lowStockOnly))}
                  >
                    {section.filters.lowStockOnly ? "Show all" : "Low stock only"}
                  </button>
                }
                footer={section.nextCursor ? <p className="quiet">Showing first {section.items?.length ?? 0} SKUs. Ask to list stock for more.</p> : undefined}
              />
            );
          }
          return (
            <DataTable
              key={index}
              title={section.title}
              headingLevel="h2"
              framed
              error={section.error}
              columns={poColumns}
              rows={section.orders ?? []}
              rowKey={(row) => row.poId}
              emptyMessage="No purchase orders match."
              headerRight={
                <select
                  className="group-select"
                  aria-label={`Filter ${safeText(section.title)} by status`}
                  value={section.filters.status ?? ""}
                  disabled={busy}
                  onChange={(e) => void runUpdate(() => changePoSectionStatus(app, board, index, (e.target.value || undefined) as PoStatus | undefined))}
                >
                  <option value="">All statuses</option>
                  <option value="submitted">Submitted</option>
                  <option value="approved">Approved</option>
                  <option value="received">Received</option>
                  <option value="cancelled">Cancelled</option>
                </select>
              }
            />
          );
        })}
      </div>
    </div>
  );
}
