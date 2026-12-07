import type { ReactNode } from "react";
import { money, safeText } from "../host";
import { DataTable } from "./data-table";
import type { TableColumn } from "./data-table";
import { Section } from "./section";

export type ChartRow = {
  name: string;
  orders: number;
  units: number;
  revenue: number;
};

export type ChartProps = {
  title?: string;
  subtitle?: string;
  headingLevel?: "h1" | "h2";
  framed?: boolean;
  headerRight?: ReactNode;
  orientation: "columns" | "bars";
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
  orientation,
  categoryLabel,
  rows,
  emptyMessage = "No sales in this period.",
  error,
}: ChartProps) {
  const highest = Math.max(...rows.map(({ revenue }) => revenue), 1);
  const share = (revenue: number) => `${(revenue / highest) * 100}%`;
  const columns: TableColumn<ChartRow>[] = [
    { key: "name", label: categoryLabel, render: (row) => safeText(row.name) },
    { key: "orders", label: "Orders", align: "right", render: (row) => row.orders },
    { key: "units", label: "Units", align: "right", render: (row) => row.units },
    { key: "revenue", label: "Revenue", align: "right", render: (row) => money(row.revenue) },
  ];

  return (
    <Section title={title} subtitle={subtitle} headingLevel={headingLevel} framed={framed} headerRight={headerRight} error={error}>
      {!rows.length ? <p className="quiet">{emptyMessage}</p> : <>
        {orientation === "columns"
          // Time runs left to right. Names are compared top to bottom.
          ? (
            <figure style={{ margin: 0 }}>
              <div className="columns" aria-hidden="true">
                {rows.map(({ name, revenue }) => (
                  <div key={name} title={`${safeText(name)}: ${money(revenue)}`}>
                    <div className="bar" style={{ height: share(revenue) }} />
                  </div>
                ))}
              </div>
              <div className="axis" aria-hidden="true">
                <span>{safeText(rows[0].name)}</span>
                {rows.length > 1 && <span>{safeText(rows.at(-1)!.name)}</span>}
              </div>
            </figure>
          )
          : (
            <div className="bars" aria-hidden="true">
              {rows.map(({ name, revenue }, index) => [
                <div className="name" key={`name${index}`}>{safeText(name)}</div>,
                <div className="track" key={`bar${index}`} title={`${safeText(name)}: ${money(revenue)}`}>
                  <div style={{ flex: 1 }}><div className="bar" style={{ width: share(revenue) }} /></div>
                  <span className="number">{money(revenue)}</span>
                </div>,
              ])}
            </div>
          )}
        {/* The same numbers as text, for screen readers and exact values. */}
        <details>
          <summary>Show as a table</summary>
          <DataTable columns={columns} rows={rows} rowKey={(_, index) => index} />
        </details>
      </>}
    </Section>
  );
}
