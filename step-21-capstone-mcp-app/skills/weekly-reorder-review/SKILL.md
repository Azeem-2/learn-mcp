---
name: weekly-reorder-review
description: Run a structured weekly stock check, identify low-stock items, group proposed reorders by preferred supplier, and explain each line before building a purchase-order draft.
---

# Weekly Reorder Review

Use this procedure whenever a stockroom worker or manager asks for a weekly reorder review, stock replenishment check, or what needs to be ordered.

## Steps

1. **Read company rules first.**
   - If the `company-playbook` skill is available, read it for reorder rules, approver thresholds, and the ordering window.
   - If the client does not support Skills, call `get_reorder_guide` to load both these steps and the company playbook.
   - Call `get_company_settings` to check the company's currency and low-stock buffer percentage.

2. **Check low-stock products and what is already on order.**
   - Call `list_stock` with `lowStockOnly: true` to list every SKU at or below its effective reorder threshold.
   - Each item includes both `onHand` and `onOrder` (units on submitted and approved purchase orders that have not arrived yet). Use `onOrder` directly instead of opening each purchase order; call `list_purchase_orders` or `get_purchase_order` only if you need details for a specific order.
   - If there are more pages (`nextCursor`), fetch the next page until all low-stock items are reviewed.

3. **Check supplier prices and lead times.**
   - Call `list_suppliers` to confirm preferred suppliers, unit costs, minimum order quantities (MOQ), and lead times.
   - For each low-stock item whose `onHand + onOrder` is still below its effective reorder point, recommend at least the larger of the product's `reorderQuantity` and the supplier's `minOrderQty`.

4. **Present a clear plan grouped by supplier.**
   - Show each item's SKU, current stock (`onHand`), already-on-order quantity (`onOrder`), reorder point, recommended order quantity, unit cost, and estimated line total.
   - Note which manager should approve the order according to the company playbook (remember: a manager cannot approve a PO they submitted unless they are the company's only manager).

5. **Build the draft only after the user agrees.**
   - Use `add_to_po_draft` to stage the chosen supplier's items, `view_po_draft` to verify current costs, and `submit_po_draft` once the user confirms.
   - Never call `approve_purchase_order`, `cancel_purchase_order`, or `clear_po_draft` without explicit user confirmation.
