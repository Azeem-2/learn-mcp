import type { App } from "@modelcontextprotocol/ext-apps/react";
import { useState } from "react";
import { callTool, money, safeText } from "./host";
import { Form } from "./lib";

export type ReorderSupplier = {
  supplierId: number;
  name: string;
  leadTimeDays: number;
};

export type ReorderProduct = {
  productId: number;
  sku: string;
  productName: string;
  unitCost: number;
  minOrderQty: number;
  preferred: boolean;
  onHand: number;
  onOrder: number;
  reorderPoint: number;
  reorderQuantity: number;
  isLowStock: boolean;
};

export type ReorderFormData = {
  locations: { locationId: number; code: string; name: string }[];
  suppliers: ReorderSupplier[];
  selectedSupplierId: number | null;
  products: ReorderProduct[];
  lowStockOnly: boolean;
  hasExistingDraft: boolean;
};

export type DraftLine = { productId: number; quantity: number };

export function initialLinesFor(products: readonly ReorderProduct[]): DraftLine[] {
  if (!products.length) return [];
  // Skip products that are already on their way. A draft holds at most 25 products.
  const needed = products.filter((p) => p.isLowStock && p.onHand + p.onOrder <= p.reorderPoint).slice(0, 25);
  const picked = needed.length ? needed : [products[0]];
  return picked.map((p) => ({ productId: p.productId, quantity: Math.max(p.reorderQuantity, p.minOrderQty) }));
}

export function fetchSupplierReorderForm(app: App, supplierId: number, lowStockOnly: boolean) {
  return callTool<ReorderFormData>(app, "open_reorder_form", { supplierId, lowStockOnly });
}

export function saveReorderDraft(
  app: App,
  args: { supplierId: number; locationId: number; notes: string; items: DraftLine[] },
) {
  return callTool<{ empty: boolean }>(app, "add_to_po_draft", {
    supplierId: args.supplierId,
    locationId: args.locationId,
    ...(args.notes.trim() ? { notes: args.notes.trim() } : {}),
    items: args.items,
    replace: true,
  });
}

export function ReorderForm({ first, app, initialSubmitted = false }: { first: ReorderFormData; app: App; initialSubmitted?: boolean }) {
  const [suppliers, setSuppliers] = useState(first.suppliers);
  const [supplierId, setSupplierId] = useState<number>(first.selectedSupplierId ?? first.suppliers[0]?.supplierId ?? 0);
  const [products, setProducts] = useState(first.products);
  const [locationId, setLocationId] = useState<number>(first.locations[0]?.locationId ?? 0);
  const [notes, setNotes] = useState("");
  const [lines, setLines] = useState<DraftLine[]>(() => initialLinesFor(first.products));
  const [hasExistingDraft, setHasExistingDraft] = useState(first.hasExistingDraft);
  const [submitted, setSubmitted] = useState(initialSubmitted);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string>();
  const [notice, setNotice] = useState<string>();

  const supplier = suppliers.find((s) => s.supplierId === supplierId);
  const productById = new Map(products.map((p) => [p.productId, p]));
  const totalCost = Math.round(
    lines.reduce((sum, line) => sum + (productById.get(line.productId)?.unitCost ?? 0) * line.quantity, 0) * 100,
  ) / 100;
  const locked = busy || submitted;

  if (!suppliers.length || !first.locations.length) {
    return <Form title="Reorder form"><p className="quiet">No suppliers or warehouse locations are configured yet.</p></Form>;
  }

  async function onSupplierChange(nextId: number) {
    if (locked) return;
    setBusy(true);
    setProblem(undefined);
    setNotice(undefined);
    const reply = await fetchSupplierReorderForm(app, nextId, first.lowStockOnly);
    if (reply.data) {
      setSuppliers(reply.data.suppliers);
      setSupplierId(reply.data.selectedSupplierId ?? nextId);
      setProducts(reply.data.products);
      setLines(initialLinesFor(reply.data.products));
      setHasExistingDraft(reply.data.hasExistingDraft);
    }
    setProblem(reply.problem);
    setBusy(false);
  }

  function addLine() {
    if (locked) return;
    const unused = products.find((p) => !lines.some((l) => l.productId === p.productId)) ?? products[0];
    if (!unused) return;
    setLines((prev) => [...prev, { productId: unused.productId, quantity: Math.max(unused.reorderQuantity, unused.minOrderQty) }]);
  }

  async function saveDraftAndMaybeSubmit(submitNow: boolean) {
    if (locked) return;
    if (!lines.length) { setProblem("Add at least one product line."); return; }
    const merged = new Map<number, number>();
    for (const line of lines) {
      if (!Number.isInteger(line.quantity) || line.quantity < 1) { setProblem("Every quantity must be at least 1."); return; }
      merged.set(line.productId, (merged.get(line.productId) ?? 0) + line.quantity);
    }
    setBusy(true);
    setProblem(undefined);
    setNotice(undefined);
    const draftReply = await saveReorderDraft(app, {
      supplierId,
      locationId,
      notes,
      items: [...merged.entries()].map(([productId, quantity]) => ({ productId, quantity })),
    });
    if (draftReply.problem) {
      setProblem(draftReply.problem);
      setBusy(false);
      return;
    }
    if (!submitNow) {
      setHasExistingDraft(true);
      setNotice("Saved to your purchase-order draft. Use view_po_draft or submit_po_draft when ready.");
      await app.updateModelContext({
        content: [{ type: "text", text: `The user staged ${merged.size} line(s) for supplier ${supplier?.name ?? supplierId} in their PO draft.` }],
      }).catch(() => {});
      setBusy(false);
      return;
    }
    const submitReply = await callTool<{ order: { poId: number; totalCost: number } }>(app, "submit_po_draft", {});
    if (submitReply.problem) {
      setHasExistingDraft(true);
      setProblem(submitReply.problem);
    } else if (submitReply.data) {
      setSubmitted(true);
      setHasExistingDraft(false);
      setNotice(`Submitted PO #${submitReply.data.order.poId} (total ${money(submitReply.data.order.totalCost)}). Waiting for manager approval.`);
      await app.updateModelContext({
        content: [{ type: "text", text: `The user submitted purchase order #${submitReply.data.order.poId} from the reorder form.` }],
      }).catch(() => {});
    }
    setBusy(false);
  }

  return (
    <Form
      title="New purchase order"
      subtitle={supplier ? `Lead time: ${supplier.leadTimeDays} day(s) · Estimated total: ${money(totalCost)}` : undefined}
      error={problem}
      status={notice ? <p role="status">{safeText(notice)}</p> : undefined}
      actions={
        <>
          <button type="button" disabled={locked || !products.length} onClick={addLine}>Add product</button>
          <button type="button" disabled={locked} onClick={() => void saveDraftAndMaybeSubmit(false)}>
            {busy ? "Saving…" : "Save to draft"}
          </button>
          <button type="button" disabled={locked} onClick={() => void saveDraftAndMaybeSubmit(true)}>
            {submitted ? "Submitted" : busy ? "Submitting…" : "Submit PO"}
          </button>
        </>
      }
    >
      {hasExistingDraft && !submitted && (
        <p className="quiet" role="note">
          You have an existing purchase-order draft. Saving or submitting this form will replace its lines.
        </p>
      )}
      <label>
        Supplier
        <select value={supplierId} disabled={locked} onChange={(e) => void onSupplierChange(Number(e.target.value))}>
          {suppliers.map((s) => (
            <option key={s.supplierId} value={s.supplierId}>{safeText(s.name)}</option>
          ))}
        </select>
      </label>
      <label>
        Deliver to warehouse
        <select value={locationId} disabled={locked} onChange={(e) => setLocationId(Number(e.target.value))}>
          {first.locations.map((loc) => (
            <option key={loc.locationId} value={loc.locationId}>{safeText(`${loc.code} — ${loc.name}`)}</option>
          ))}
        </select>
      </label>
      <label>
        Notes (optional)
        <input type="text" maxLength={200} value={notes} disabled={locked} onChange={(e) => setNotes(e.target.value)} placeholder="Weekly replenishment" />
      </label>
      {lines.map((line, index) => (
        <div className="row" key={index}>
          <select
            aria-label={`Product ${index + 1}`}
            value={line.productId}
            disabled={locked}
            onChange={(e) => setLines((prev) => prev.map((l, i) => i === index ? { ...l, productId: Number(e.target.value) } : l))}
          >
            {products.map((p) => (
              <option key={p.productId} value={p.productId}>
                {safeText(`${p.sku} · ${p.productName} (${money(p.unitCost)}, on hand ${p.onHand}, on order ${p.onOrder}, min ${p.minOrderQty})`)}
              </option>
            ))}
          </select>
          <input
            type="number"
            aria-label={`Quantity ${index + 1}`}
            min={1}
            max={10000}
            value={line.quantity}
            disabled={locked}
            onChange={(e) => setLines((prev) => prev.map((l, i) => i === index ? { ...l, quantity: Number(e.target.value) } : l))}
          />
          <button type="button" disabled={locked || lines.length === 1} onClick={() => setLines((prev) => prev.filter((_, i) => i !== index))}>
            Remove
          </button>
        </div>
      ))}
    </Form>
  );
}
