import type { App } from "@modelcontextprotocol/ext-apps/react";
import { useState } from "react";
import { callTool, money, safeText } from "./host";
import { DataTable } from "./lib";
import type { TableColumn } from "./lib";

export type OrderRow = { orderId: number; orderDate: string; customer: string; products: number; total: number };
export type Orders = { orders: OrderRow[]; nextCursor: string | null };

export const orderColumns: TableColumn<OrderRow>[] = [
  { key: "orderId", label: "Order", nowrap: true, render: (order) => order.orderId },
  { key: "orderDate", label: "Date", nowrap: true, render: (order) => order.orderDate },
  { key: "customer", label: "Customer", render: (order) => safeText(order.customer) },
  { key: "products", label: "Products", align: "right", render: (order) => order.products },
  { key: "total", label: "Total", align: "right", render: (order) => money(order.total) },
];

export function OrdersTable({ first, app, input }: { first: Orders; app: App; input: Record<string, unknown> }) {
  const [page, setPage] = useState(first);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string>();

  async function loadMore() {
    setBusy(true);
    const { data, problem } = await callTool<Orders>(app, "list_orders", { ...input, cursor: page.nextCursor });
    if (data) setPage({ orders: [...page.orders, ...data.orders], nextCursor: data.nextCursor });
    setProblem(problem);
    setBusy(false);
  }

  return (
    <DataTable
      title={page.orders.length ? "Orders" : undefined}
      columns={orderColumns}
      rows={page.orders}
      rowKey={(order) => order.orderId}
      emptyMessage="No orders match."
      footer={<>
        {problem && <p className="problem" role="alert">{safeText(problem)}</p>}
        {page.nextCursor && (
          <div className="actions">
            <button type="button" disabled={busy} onClick={loadMore}>{busy ? "Loading…" : "Show more"}</button>
          </div>
        )}
      </>}
    />
  );
}
