import type { App } from "@modelcontextprotocol/ext-apps/react";
import { useState } from "react";
import { callTool, money, safeText } from "./host";
import { Chart, DataTable, KpiCards, Report } from "./lib";
import type { ChartRow, ReportSummary } from "./lib";
import { orderColumns } from "./orders-table";
import type { OrderRow } from "./orders-table";

export type GroupBy = "month" | "product" | "customer";
export type KpiMetric = "revenue" | "orders" | "units" | "average_order_value" | "active_customers";
export type KpiCard = { metric: KpiMetric; label: string; value: number; format: "money" | "integer" | "number" };

export type DashboardSection =
  | { kind: "kpis"; title: string; metrics: KpiMetric[]; items?: KpiCard[]; error?: string }
  | { kind: "chart"; title: string; groupBy: GroupBy; totalRevenue?: number; rows?: ChartRow[]; error?: string }
  | { kind: "table"; title: string; filters: { customer?: string; product?: string; limit: number }; orders?: OrderRow[]; nextCursor?: string | null; error?: string }
  | { kind: "report"; title: string; year: number; runId?: string; status?: string; approvedBy?: string | null; summary?: ReportSummary; error?: string };

export type DashboardData = {
  title: string;
  from: string | null;
  to: string | null;
  customer?: string | null;
  product?: string | null;
  sections: DashboardSection[];
};

const groupLabels: Record<GroupBy, string> = { month: "Month", product: "Product", customer: "Customer" };

export function formatKpiValue(card: KpiCard): string {
  if (card.format === "money") return money(card.value);
  if (card.format === "integer") return Math.round(card.value).toLocaleString();
  return card.value.toLocaleString();
}

// Reconstructs a clean show_dashboard input matching the strict server schema.
export function buildDashboardArgs(
  data: DashboardData,
  overrides: { from?: string | null; to?: string | null; chartGroup?: { index: number; groupBy: GroupBy } } = {},
): Record<string, unknown> {
  const from = overrides.from !== undefined ? overrides.from : data.from;
  const to = overrides.to !== undefined ? overrides.to : data.to;
  const sections = data.sections.map((section, index) => {
    if (section.kind === "kpis") return { kind: "kpis", title: section.title, metrics: section.metrics };
    if (section.kind === "chart") {
      const nextGroup = overrides.chartGroup?.index === index ? overrides.chartGroup.groupBy : section.groupBy;
      const title = section.title === `Revenue by ${section.groupBy}` ? `Revenue by ${nextGroup}` : section.title;
      return { kind: "chart", title, groupBy: nextGroup };
    }
    if (section.kind === "table") {
      return {
        kind: "table",
        title: section.title,
        ...(section.filters.customer ? { customer: section.filters.customer } : {}),
        ...(section.filters.product ? { product: section.filters.product } : {}),
        limit: section.filters.limit,
      };
    }
    return { kind: "report", title: section.title, year: section.year };
  });
  return {
    title: data.title,
    ...(from ? { from } : {}),
    ...(to ? { to } : {}),
    ...(data.customer ? { customer: data.customer } : {}),
    ...(data.product ? { product: data.product } : {}),
    sections,
  };
}

export async function applyDateRange(app: App, current: DashboardData, nextFrom: string, nextTo: string) {
  const from = nextFrom.trim() || null;
  const to = nextTo.trim() || null;
  if (from && to && from > to) return { problem: "Start date must not be after end date." };
  const reply = await callTool<DashboardData>(app, "show_dashboard", buildDashboardArgs(current, { from, to }));
  if (reply.data) {
    const label = from && to ? `${from} to ${to}` : from ? `from ${from}` : to ? `through ${to}` : "all dates";
    await app.updateModelContext({
      content: [{ type: "text", text: `The user changed the "${current.title}" dashboard date range to ${label}.` }],
    }).catch(() => {});
  }
  return reply;
}

export async function changeChartGroupBy(app: App, current: DashboardData, sectionIndex: number, nextGroupBy: GroupBy) {
  const target = current.sections[sectionIndex];
  const oldGroup = target?.kind === "chart" ? target.groupBy : "month";
  const reply = await callTool<DashboardData>(
    app,
    "show_dashboard",
    buildDashboardArgs(current, { chartGroup: { index: sectionIndex, groupBy: nextGroupBy } }),
  );
  if (reply.data) {
    await app.updateModelContext({
      content: [{ type: "text", text: `The user changed the chart in "${current.title}" from ${oldGroup} to ${nextGroupBy}.` }],
    }).catch(() => {});
  }
  return reply;
}

export function Dashboard({ first, app }: { first: DashboardData; app: App }) {
  const [board, setBoard] = useState(first);
  const [from, setFrom] = useState(first.from ?? "");
  const [to, setTo] = useState(first.to ?? "");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string>();

  async function onApplyDates(nextFrom: string, nextTo: string) {
    setBusy(true);
    setProblem(undefined);
    const reply = await applyDateRange(app, board, nextFrom, nextTo);
    if (reply.data) {
      setBoard(reply.data);
      setFrom(reply.data.from ?? "");
      setTo(reply.data.to ?? "");
    }
    setProblem(reply.problem);
    setBusy(false);
  }

  async function onGroupChange(index: number, nextGroupBy: GroupBy) {
    setBusy(true);
    setProblem(undefined);
    const reply = await changeChartGroupBy(app, board, index, nextGroupBy);
    if (reply.data) setBoard(reply.data);
    setProblem(reply.problem);
    setBusy(false);
  }

  return (
    <div className="dashboard">
      <header className="dashboard-head">
        <h1>{safeText(board.title)}</h1>
        {(board.customer || board.product) && (
          <p className="quiet">
            Showing only {[board.customer ? `customer "${safeText(board.customer)}"` : "", board.product ? `product "${safeText(board.product)}"` : ""].filter(Boolean).join(" and ")}
          </p>
        )}
        <div className="toolbar" role="group" aria-label="Date range">
          <label className="field-inline">
            <span>From</span>
            <input type="date" aria-label="From date" value={from} disabled={busy} onChange={(e) => setFrom(e.target.value)} />
          </label>
          <label className="field-inline">
            <span>To</span>
            <input type="date" aria-label="To date" value={to} disabled={busy} onChange={(e) => setTo(e.target.value)} />
          </label>
          <button type="button" disabled={busy} onClick={() => void onApplyDates(from, to)}>{busy ? "Updating…" : "Apply"}</button>
          {(from || to || board.from || board.to) && (
            <button type="button" disabled={busy} onClick={() => void onApplyDates("", "")}>Clear</button>
          )}
        </div>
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
                items={(section.items ?? []).map((card) => ({
                  id: card.metric,
                  label: card.label,
                  value: formatKpiValue(card),
                }))}
              />
            );
          }
          if (section.kind === "chart") {
            return (
              <Chart
                key={index}
                title={section.title}
                subtitle={section.error ? undefined : `Total ${money(section.totalRevenue ?? 0)}`}
                headingLevel="h2"
                framed
                error={section.error}
                orientation={section.groupBy === "month" ? "columns" : "bars"}
                categoryLabel={groupLabels[section.groupBy]}
                rows={section.rows ?? []}
                headerRight={
                  <select
                    className="group-select"
                    aria-label={`Group ${safeText(section.title)} by`}
                    value={section.groupBy}
                    disabled={busy}
                    onChange={(e) => void onGroupChange(index, e.target.value as GroupBy)}
                  >
                    <option value="month">By month</option>
                    <option value="product">By product</option>
                    <option value="customer">By customer</option>
                  </select>
                }
              />
            );
          }
          if (section.kind === "table") {
            const filterBits = [
              section.filters.customer ? `customer "${section.filters.customer}"` : null,
              section.filters.product ? `product "${section.filters.product}"` : null,
            ].filter(Boolean);
            return (
              <DataTable
                key={index}
                title={section.title}
                subtitle={filterBits.length ? `Filtered by ${filterBits.join(", ")}` : undefined}
                headingLevel="h2"
                framed
                error={section.error}
                columns={orderColumns}
                rows={section.orders ?? []}
                rowKey={(order) => order.orderId}
                emptyMessage="No orders match."
                footer={section.nextCursor ? <p className="quiet">Showing first {section.orders?.length ?? 0} orders. Ask to list orders for more pages.</p> : undefined}
              />
            );
          }
          return (
            <Report
              key={index}
              title={section.title}
              headingLevel="h2"
              framed
              error={section.error}
              statusLabel={section.status === "published" ? "Published" : section.status === "waiting_for_approval" ? "Waiting for admin approval" : section.status}
              summary={section.summary}
            />
          );
        })}
      </div>
    </div>
  );
}
