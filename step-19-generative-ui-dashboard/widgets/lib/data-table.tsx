import type { ReactNode } from "react";
import { Section } from "./section";

export type TableColumn<Row> = {
  key: string;
  label: string;
  align?: "left" | "right";
  nowrap?: boolean;
  render: (row: Row) => ReactNode;
};

export type DataTableProps<Row> = {
  title?: string;
  subtitle?: string;
  headingLevel?: "h1" | "h2";
  framed?: boolean;
  headerRight?: ReactNode;
  columns: TableColumn<Row>[];
  rows: Row[];
  rowKey: (row: Row, index: number) => string | number;
  emptyMessage?: string;
  error?: string;
  footer?: ReactNode;
};

export function DataTable<Row>({
  title,
  subtitle,
  headingLevel,
  framed,
  headerRight,
  columns,
  rows,
  rowKey,
  emptyMessage = "No rows to show.",
  error,
  footer,
}: DataTableProps<Row>) {
  return (
    <Section title={title} subtitle={subtitle} headingLevel={headingLevel} framed={framed} headerRight={headerRight} error={error}>
      {!rows.length
        ? <p className="quiet">{emptyMessage}</p>
        : (
          <div className="scroll">
            <table>
              <thead>
                <tr>
                  {columns.map((col) => (
                    <th key={col.key} className={col.align === "right" ? "number" : undefined}>{col.label}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {rows.map((row, index) => (
                  <tr key={rowKey(row, index)}>
                    {columns.map((col) => (
                      <td
                        key={col.key}
                        className={col.align === "right" ? "number" : col.nowrap ? "nowrap" : undefined}
                      >
                        {col.render(row)}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      {footer}
    </Section>
  );
}
