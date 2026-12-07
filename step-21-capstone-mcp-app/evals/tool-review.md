# Tool & Description Review — Stockroom Inventory

Use this checklist whenever a prompt fails in `npm run evals` or picks the wrong tool/widget.

1. **Tool separation:**
   - `list_stock` -> paginated stock table (`stock-table` widget), low-stock filter, search, category filter.
   - `get_product` -> single SKU/product breakdown by location, suppliers, and recent movements (no widget).
   - `open_reorder_form` -> interactive form (`reorder-form` widget) for staging/submitting a reorder.
   - `add_to_po_draft` / `view_po_draft` / `clear_po_draft` / `submit_po_draft` -> conversational multi-turn PO draft workflow.
   - `get_purchase_order` / `submit_po_draft` / `approve_purchase_order` / `receive_purchase_order` -> single PO card (`po-card` widget).
   - `show_inventory_dashboard` -> multi-section KPI/chart/stock/PO overview (`inventory-dashboard` widget).
   - `get_reorder_guide` -> fallback for weekly reorder steps and company playbook when Skills are not supported.
2. **Confused pairs to watch:**
   - `list_stock` vs `show_inventory_dashboard`: single table browse -> `list_stock`; multi-section overview or KPIs -> `show_inventory_dashboard`.
   - `open_reorder_form` vs `add_to_po_draft`: "open the reorder form" -> `open_reorder_form`; "add 40 units to my draft" -> `add_to_po_draft`.
   - `record_stock_movement` vs `receive_purchase_order`: ad-hoc sale/damage/adjustment -> `record_stock_movement`; receiving an approved PO -> `receive_purchase_order`.
