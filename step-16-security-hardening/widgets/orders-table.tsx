import type { App } from "@modelcontextprotocol/ext-apps/react";
import { useState } from "react";
import { callTool, money, safeText } from "./host";

export type Orders = {
  orders: { orderId: number; orderDate: string; customer: string; products: number; total: number }[];
  nextCursor: string | null;
};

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

  if (!page.orders.length) return <p className="quiet">No orders match.</p>;
  return <>
    <h1>Orders</h1>
    <div className="scroll">
      <table>
        <thead><tr><th>Order</th><th>Date</th><th>Customer</th><th className="number">Products</th><th className="number">Total</th></tr></thead>
        <tbody>
          {page.orders.map((order) => <tr key={order.orderId}>
            <td className="nowrap">{order.orderId}</td><td className="nowrap">{order.orderDate}</td><td>{safeText(order.customer)}</td>
            <td className="number">{order.products}</td><td className="number">{money(order.total)}</td>
          </tr>)}
        </tbody>
      </table>
    </div>
    {problem && <p className="problem" role="alert">{problem}</p>}
    {page.nextCursor && <div className="actions"><button disabled={busy} onClick={loadMore}>{busy ? "Loading…" : "Show more"}</button></div>}
  </>;
}
