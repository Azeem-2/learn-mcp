# Cross-Client Test Plan — Stockroom Inventory (`learn-mcp-step-21`)

Run this checklist against staging before promoting to production. Test on all three target clients: **claude.ai**, **Claude Desktop**, and **ChatGPT**.

## Target Clients

- [ ] **claude.ai** connected over Streamable HTTP (`/mcp`) with OAuth sign-in
- [ ] **Claude Desktop** connected over Streamable HTTP (`/mcp`) with OAuth sign-in
- [ ] **ChatGPT** connected as a custom MCP server (ChatGPT Plugins) with OAuth sign-in

## Widgets (`ui://` MCP Apps)

Verify every widget renders cleanly in light and dark themes, escapes special characters, and falls back to plain text on clients without MCP Apps:

- [ ] `stock-table` (`ui://stockroom/stock-table.html`) — triggered by `list_stock`; test the **On order** column, **Low stock only** toggle, filtered subtitle text, and **Show more** pagination
- [ ] `reorder-form` (`ui://stockroom/reorder-form.html`) — triggered by `open_reorder_form`; test switching suppliers (fetches selected supplier's products), **on order** display, existing-draft replacement notice, saving a draft without doubling quantities, submitting a PO, and form lock after submit
- [ ] `po-card` (`ui://stockroom/po-card.html`) — triggered by `get_purchase_order`, `submit_po_draft`, `approve_purchase_order`, and `receive_purchase_order`; test member names (and `"Former member"`) and receiving an approved PO from the card
- [ ] `inventory-dashboard` (`ui://stockroom/inventory-dashboard.html`) — triggered by `show_inventory_dashboard`; test composing 2–4 sections (including **On order** in the stock table) and toggling the stock/PO filters

## Tool Coverage Checklist

### Inventory, Catalog & Suppliers
- [ ] `list_stock` — full list, `onOrder` counts, `lowStockOnly: true`, category/search/location filters (with matching `lowStockCount` and summary text), and pagination
- [ ] `get_product` — look up by `productId` and by `sku`, verify `onOrder`, location stock, supplier prices, and recent movements with member names (or `"Former member"`)
- [ ] `record_stock_movement` — add stock (including opening count with reason `adjustment`), deduct stock, verify member name, and confirm negative stock is refused cleanly
- [ ] `list_suppliers` — full supplier list and filtered by `productId` or `search`
- [ ] `save_location` — manager-only create and update by code, returning `locationId`
- [ ] `save_supplier` — manager-only create and update by name, returning `supplierId`
- [ ] `save_product` — manager-only create and update by SKU with up to 10 supplier prices (at most one preferred), leaving stock unchanged

### Purchase-Order Drafts (Per-User Durable Object)
- [ ] `add_to_po_draft` — build a draft over multiple messages (additive by default, quantity 0 removes, `replace: true` replaces existing lines)
- [ ] `view_po_draft` — verify live supplier prices and estimated total
- [ ] `clear_po_draft` — verify confirmation prompt (elicitation or two-call fallback) before discarding
- [ ] `submit_po_draft` — refuse lines below supplier MOQ (unlocking draft with nothing created), submit valid draft into a `submitted` PO with member names, and verify repeating returns the same PO without duplicates

### Purchase Orders & Approvals
- [ ] `open_reorder_form` — load locations, suppliers, and only the selected supplier's products (low stock first, max 100, exact `onHand` and `onOrder`) plus `hasExistingDraft`
- [ ] `list_purchase_orders` — list all POs and filter by `status` (`submitted`, `approved`, `received`, `cancelled`)
- [ ] `get_purchase_order` — inspect one PO card with lines, member names, and timestamps
- [ ] `approve_purchase_order` — verify manager-only check, pre-confirmation refusal on missing/non-submitted POs, confirmation prompt, and separation of duties (submitter refused when another manager exists)
- [ ] `receive_purchase_order` — receive an approved PO into stock and verify calling a second time adds zero duplicate stock
- [ ] `cancel_purchase_order` — verify manager-only check, pre-confirmation refusal on missing/cancelled/received POs, and confirmation prompt

### Dashboard, Skills & Fallback
- [ ] `show_inventory_dashboard` — compose `kpis`, `category_chart`, `stock_table`, and `po_table` from user intent
- [ ] `get_reorder_guide` — confirm clients without Skills support still read `weekly-reorder-review` steps and the company playbook
- [ ] `update_playbook` — verify manager-only check, saving `reorderRules`, `approvers`, and `orderWindow`, and isolation across companies

### Company, Members, Settings & Audit
- [ ] `list_my_companies` — verify connected company flag and no switching without reconnecting
- [ ] `list_company_members` — verify manager-only check and roles (`staff`, `manager`)
- [ ] `invite_member` — invite as `staff` or `manager`, share link, verify verified-email requirement
- [ ] `remove_member` — verify manager-only check, confirmation prompt, and refusal when removing the last manager
- [ ] `get_company_settings` — verify currency, low-stock buffer, and default lead time
- [ ] `update_company_settings` — verify manager-only check and partial updates preserve omitted fields
- [ ] `list_audit_log` — verify manager-only check, filtering by `tool`/`result`, and zero arguments or secrets recorded

## Security & Isolation Spot Checks
- [ ] Two companies signed in simultaneously see only their own stock, suppliers, POs, playbooks, drafts, and audit logs
- [ ] Staff user is refused (`403 Forbidden`) on every manager tool
- [ ] Declining or mistyping a confirmation cancels the action without mutating data
