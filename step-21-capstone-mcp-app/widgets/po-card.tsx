import type { App } from "@modelcontextprotocol/ext-apps/react";
import { useState } from "react";
import { callTool, money, safeText } from "./host";
import { DataTable, Section } from "./lib";
import type { TableColumn } from "./lib";

export type PoLineRow = {
  productId: number;
  sku: string;
  productName: string;
  quantity: number;
  unitCost: number;
  lineTotal: number;
};

export type PoDetail = {
  poId: number;
  status: "submitted" | "approved" | "received" | "cancelled";
  supplierId: number;
  supplierName: string;
  locationId: number;
  locationCode: string;
  locationName: string;
  notes: string | null;
  submittedBy: string;
  submittedAt: string;
  approvedBy: string | null;
  approvedAt: string | null;
  receivedBy: string | null;
  receivedAt: string | null;
  cancelledBy: string | null;
  cancelledAt: string | null;
  lines: PoLineRow[];
  totalCost: number;
};

export type PoCardPayload = {
  order: PoDetail;
  alreadyReceived?: boolean;
  movementsAdded?: number;
};

const lineColumns: TableColumn<PoLineRow>[] = [
  { key: "sku", label: "SKU", nowrap: true, render: (line) => safeText(line.sku) },
  { key: "name", label: "Product", render: (line) => safeText(line.productName) },
  { key: "qty", label: "Qty", align: "right", render: (line) => line.quantity },
  { key: "cost", label: "Unit cost", align: "right", render: (line) => money(line.unitCost) },
  { key: "total", label: "Line total", align: "right", render: (line) => money(line.lineTotal) },
];

const statusLabels: Record<PoDetail["status"], string> = {
  submitted: "Submitted — waiting for manager approval",
  approved: "Approved — ready to receive",
  received: "Received into stock",
  cancelled: "Cancelled",
};

export function PoCard({ first, app }: { first: PoCardPayload; app: App }) {
  const [order, setOrder] = useState(first.order);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string>();
  const [notice, setNotice] = useState<string>();

  async function receiveNow() {
    setBusy(true);
    setProblem(undefined);
    setNotice(undefined);
    const reply = await callTool<PoCardPayload>(app, "receive_purchase_order", { poId: order.poId });
    if (reply.data?.order) {
      setOrder(reply.data.order);
      const msg = reply.data.alreadyReceived
        ? "Already received earlier; no duplicate stock added."
        : `Received into ${reply.data.order.locationCode} (${reply.data.movementsAdded ?? 0} stock movement(s) added).`;
      setNotice(msg);
      await app.updateModelContext({
        content: [{ type: "text", text: `The user received purchase order #${reply.data.order.poId} from the PO card.` }],
      }).catch(() => {});
    }
    setProblem(reply.problem);
    setBusy(false);
  }

  return (
    <Section
      title={`Purchase Order #${order.poId}`}
      subtitle={`${safeText(order.supplierName)} · ${safeText(order.locationCode)} (${safeText(order.locationName)}) · ${statusLabels[order.status]}`}
      framed
      headerRight={<strong className="nowrap">Total {money(order.totalCost)}</strong>}
    >
      {order.notes && <p className="quiet">Notes: {safeText(order.notes)}</p>}
      <DataTable columns={lineColumns} rows={order.lines} rowKey={(line) => line.productId} emptyMessage="No line items." />
      <p className="quiet subtitle">
        Submitted by {safeText(order.submittedBy)} on {safeText(order.submittedAt.slice(0, 10))}
        {order.approvedAt ? ` · Approved by ${safeText(order.approvedBy ?? "Former member")} on ${safeText(order.approvedAt.slice(0, 10))}` : ""}
        {order.receivedAt ? ` · Received by ${safeText(order.receivedBy ?? "Former member")} on ${safeText(order.receivedAt.slice(0, 10))}` : ""}
        {order.cancelledAt ? ` · Cancelled by ${safeText(order.cancelledBy ?? "Former member")} on ${safeText(order.cancelledAt.slice(0, 10))}` : ""}
      </p>
      {notice && <p role="status">{safeText(notice)}</p>}
      {problem && <p className="problem" role="alert">{safeText(problem)}</p>}
      {order.status === "submitted" && (
        <p className="quiet">To approve or cancel this order, ask a manager in chat so confirmation is recorded.</p>
      )}
      {order.status === "approved" && (
        <div className="actions">
          <button type="button" disabled={busy} onClick={() => void receiveNow()}>
            {busy ? "Receiving…" : "Mark received into stock"}
          </button>
        </div>
      )}
    </Section>
  );
}
