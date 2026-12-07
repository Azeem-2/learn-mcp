import type { ReactNode } from "react";
import { money, safeText } from "../host";
import { DataTable } from "./data-table";
import type { TableColumn } from "./data-table";
import { KpiCards } from "./kpi-cards";
import { Section } from "./section";

export type ReportBucket = { name: string; orders: number; units: number; revenue: number };
export type ReportSummary = {
  year: number;
  toYear?: number;
  totalOrders: number;
  totalUnits: number;
  totalRevenue: number;
  byMonth: ReportBucket[];
  byProduct: ReportBucket[];
  byCustomer: ReportBucket[];
};

export type ReportProps = {
  title?: string;
  headingLevel?: "h1" | "h2";
  framed?: boolean;
  headerRight?: ReactNode;
  statusLabel?: string;
  statusHint?: string;
  note?: string;
  noteIsProblem?: boolean;
  summary?: ReportSummary | null;
  error?: string;
  actions?: ReactNode;
};

function bucketColumns(label: string): TableColumn<ReportBucket>[] {
  return [
    { key: "name", label, render: (row) => safeText(row.name) },
    { key: "orders", label: "Orders", align: "right", render: (row) => row.orders },
    { key: "units", label: "Units", align: "right", render: (row) => row.units },
    { key: "revenue", label: "Revenue", align: "right", render: (row) => money(row.revenue) },
  ];
}

function Breakdown({ title, label, rows }: { title: string; label: string; rows: ReportBucket[] }) {
  if (!rows.length) return null;
  return (
    <details open>
      <summary>{title}</summary>
      <DataTable columns={bucketColumns(label)} rows={rows} rowKey={(_, index) => index} />
    </details>
  );
}

export function Report({
  title,
  headingLevel,
  framed,
  headerRight,
  statusLabel,
  statusHint,
  note,
  noteIsProblem,
  summary,
  error,
  actions,
}: ReportProps) {
  return (
    <Section title={title} headingLevel={headingLevel} framed={framed} headerRight={headerRight} error={error}>
      {statusLabel && (
        <p role="status">
          <strong>{safeText(statusLabel)}</strong>
          {statusHint && <span className="quiet"> · {safeText(statusHint)}</span>}
        </p>
      )}
      {note && <p className={noteIsProblem ? "problem" : "quiet"}>{safeText(note)}</p>}
      {actions && <div className="actions">{actions}</div>}
      {summary && <>
        <KpiCards
          items={[
            { id: "orders", label: "Orders", value: String(summary.totalOrders) },
            { id: "units", label: "Units", value: String(summary.totalUnits) },
            { id: "revenue", label: "Total revenue", value: money(summary.totalRevenue) },
          ]}
        />
        <Breakdown title="By month" label="Month" rows={summary.byMonth} />
        <Breakdown title="Top products" label="Product" rows={summary.byProduct} />
        <Breakdown title="Top customers" label="Customer" rows={summary.byCustomer} />
      </>}
    </Section>
  );
}
