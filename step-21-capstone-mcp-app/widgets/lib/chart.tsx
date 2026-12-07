import type { ReactNode } from "react";
import { money, safeText } from "../host";
import { DataTable } from "./data-table";
import type { TableColumn } from "./data-table";
import { Section } from "./section";

export type ChartRow = {
  name: string;
  skus: number;
  units: number;
  value: number;
};

export type ChartProps = {
  title?: string;
  subtitle?: string;
  headingLevel?: "h1" | "h2";
  framed?: boolean;
  headerRight?: ReactNode;
  categoryLabel: string;
  rows: ChartRow[];
  emptyMessage?: string;
  error?: string;
};

export function Chart({
  title,
  subtitle,
  headingLevel,
  framed,
  headerRight,
  categoryLabel,
  rows,
  emptyMessage = "No stock data to chart.",
  error,
}: ChartProps) {
  const highest = Math.max(...rows.map(({ value }) => value), 1);
  const share = (value: number) => `${(value / highest) * 100}%`;
  const columns: TableColumn<ChartRow>[] = [
    { key: "name", label: categoryLabel, render: (row) => safeText(row.name) },
    { key: "skus", label: "SKUs", align: "right", render: (row) => row.skus },
    { key: "units", label: "Units", align: "right", render: (row) => row.units },
    { key: "value", label: "Stock value", align: "right", render: (row) => money(row.value) },
  ];

  return (
    <Section title={title} subtitle={subtitle} headingLevel={headingLevel} framed={framed} headerRight={headerRight} error={error}>
      {!rows.length ? <p className="quiet">{emptyMessage}</p> : <>
        <div className="bars" aria-hidden="true">
          {rows.map(({ name, value }, index) => [
            <div className="name" key={`name${index}`}>{safeText(name)}</div>,
            <div className="track" key={`bar${index}`} title={`${safeText(name)}: ${money(value)}`}>
              <div style={{ flex: 1 }}><div className="bar" style={{ width: share(value) }} /></div>
              <span className="number">{money(value)}</span>
            </div>,
          ])}
        </div>
        {/* The same numbers as text, for screen readers and exact values. */}
        <details>
          <summary>Show as a table</summary>
          <DataTable columns={columns} rows={rows} rowKey={(_, index) => index} />
        </details>
      </>}
    </Section>
  );
}
