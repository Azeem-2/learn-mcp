import type { App } from "@modelcontextprotocol/ext-apps/react";
import { useState } from "react";
import { callTool, safeText } from "./host";
import { DataTable } from "./lib";
import type { TableColumn } from "./lib";

export type StockRow = {
  productId: number;
  sku: string;
  name: string;
  category: string;
  unit: string;
  onHand: number;
  onOrder: number;
  reorderPoint: number;
  effectiveReorderPoint: number;
  reorderQuantity: number;
  isLowStock: boolean;
  preferredSupplierId: number | null;
  preferredSupplierName: string | null;
  preferredUnitCost: number | null;
};

export type StockPage = {
  items: StockRow[];
  nextCursor: string | null;
  lowStockCount: number;
};

export const stockColumns: TableColumn<StockRow>[] = [
  { key: "sku", label: "SKU", nowrap: true, render: (row) => safeText(row.sku) },
  { key: "name", label: "Product", render: (row) => safeText(row.name) },
  { key: "category", label: "Category", nowrap: true, render: (row) => safeText(row.category) },
  { key: "onHand", label: "On hand", align: "right", render: (row) => `${row.onHand} ${safeText(row.unit)}` },
  { key: "onOrder", label: "On order", align: "right", render: (row) => row.onOrder },
  { key: "reorder", label: "Reorder at", align: "right", render: (row) => row.effectiveReorderPoint },
  { key: "status", label: "Status", nowrap: true, render: (row) => (row.isLowStock ? "Low" : "OK") },
  { key: "supplier", label: "Preferred supplier", render: (row) => (row.preferredSupplierName ? safeText(row.preferredSupplierName) : "—") },
];

export function StockTable({ first, app, input }: { first: StockPage; app: App; input: Record<string, unknown> }) {
  const [items, setItems] = useState(first.items);
  const [cursor, setCursor] = useState(first.nextCursor);
  const [lowCount, setLowCount] = useState(first.lowStockCount);
  const [lowOnly, setLowOnly] = useState(Boolean(input.lowStockOnly));
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string>();

  async function toggleLowOnly(nextLowOnly: boolean) {
    setBusy(true);
    setProblem(undefined);
    const { data, problem: nextProblem } = await callTool<StockPage>(app, "list_stock", {
      ...input,
      cursor: undefined,
      lowStockOnly: nextLowOnly,
    });
    if (data) {
      setLowOnly(nextLowOnly);
      setItems(data.items);
      setCursor(data.nextCursor);
      setLowCount(data.lowStockCount);
      await app.updateModelContext({
        content: [{ type: "text", text: `The user filtered the stock table to ${nextLowOnly ? "low-stock items only" : "all stock items"}.` }],
      }).catch(() => {});
    }
    setProblem(nextProblem);
    setBusy(false);
  }

  async function loadMore() {
    if (!cursor) return;
    setBusy(true);
    setProblem(undefined);
    const { data, problem: nextProblem } = await callTool<StockPage>(app, "list_stock", {
      ...input,
      lowStockOnly: lowOnly,
      cursor,
    });
    if (data) {
      setItems((prev) => [...prev, ...data.items]);
      setCursor(data.nextCursor);
      setLowCount(data.lowStockCount);
    }
    setProblem(nextProblem);
    setBusy(false);
  }

  const hasFilter = Boolean(input.category || input.search || input.locationId);
  const scopeLabel = hasFilter ? "matching these filters" : "across the company";

  return (
    <DataTable
      title={lowOnly ? "Low-stock items" : "Stock levels"}
      subtitle={`${lowCount} low-stock SKU(s) ${scopeLabel}`}
      columns={stockColumns}
      rows={items}
      rowKey={(row) => row.productId}
      emptyMessage={lowOnly ? "No low-stock items right now." : "No products match."}
      headerRight={
        <button type="button" disabled={busy} onClick={() => void toggleLowOnly(!lowOnly)}>
          {lowOnly ? "Show all stock" : "Low stock only"}
        </button>
      }
      footer={
        <>
          {problem && <p className="problem" role="alert">{safeText(problem)}</p>}
          {cursor && (
            <div className="actions">
              <button type="button" disabled={busy} onClick={() => void loadMore()}>
                {busy ? "Loading…" : "Show more"}
              </button>
            </div>
          )}
        </>
      }
    />
  );
}
