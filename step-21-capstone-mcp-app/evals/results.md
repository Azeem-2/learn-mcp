# Stockroom Inventory — Tool & Screen Eval Results

> **How this run was made.** No Anthropic API key was used, so `npm run evals` did not run. Instead, Claude Code subagents acted as the model under test:
> each loaded this step's real tool list from the deployed server (27 tools, through the claude.ai connector, signed in as Test A, an admin),
> saw only the prompts (never the expected tools), and chose one tool and its arguments per prompt. For the connector prompts they really called the tool,
> read-only tools only. Their answers were then scored with this folder's own `scoring.ts`. Differences from the API run: one agent answered every prompt
> in the same context rather than in fresh requests, the connector part ran through claude.ai's connector rather than the API's MCP connector, and no token counts were recorded.

- **Date:** 2026-12-07
- **Model:** `claude-opus-5-5 (Claude Code subagent)`
- **Overall pass rate:** 34/34 (100.0%) — PASS (threshold: 90%)
- **Part 1 (choice only):** 28/28 (100.0%)
- **Part 2 (read-only MCP connector):** 6/6 (100.0%)
- **Tokens used:** input 0, output 0, cache write 0, cache read 0

## Part 1: Tool Choice Only

| ID | Role | Prompt | Expected tool(s) | Actual tool | Expected widget | Result | Reason |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 01 | staff | Show me all products that are currently low on stock. | list_stock | list_stock | ui://stockroom/stock-table.html | PASS | ok |
| 02 | staff | List our Beverage items and how many we have on hand. | list_stock | list_stock | ui://stockroom/stock-table.html | PASS | ok |
| 03 | staff | Check stock across the warehouse for anything matching 'olive oil'. | list_stock | list_stock | ui://stockroom/stock-table.html | PASS | ok |
| 04 | staff | Look up full details, location breakdown, and recent stock movements for SKU NW-TEA-01. | get_product | get_product | — | PASS | ok |
| 05 | staff | We just shipped 5 units of product 1 from location 1 for a customer sale. Record that stock movement. | record_stock_movement | record_stock_movement | — | PASS | ok |
| 06 | staff | Two jars of product 6 were broken during unloading at location 2. Log them as damaged. | record_stock_movement | record_stock_movement | — | PASS | ok |
| 07 | staff | Who supplies product 4, and what are their unit costs and lead times? | list_suppliers | list_suppliers | — | PASS | ok |
| 08 | staff | Open the reorder form so I can pick items and place a replenishment order for supplier 1. | open_reorder_form | open_reorder_form | ui://stockroom/reorder-form.html | PASS | ok |
| 09 | staff | Start a purchase-order draft for supplier 1 with 60 units of product 1. | add_to_po_draft | add_to_po_draft | — | PASS | ok |
| 10 | staff | Add 40 units of product 4 to my current purchase-order draft. | add_to_po_draft | add_to_po_draft | — | PASS | ok |
| 11 | staff | Show me what is currently in my purchase-order draft and its estimated total. | view_po_draft | view_po_draft | — | PASS | ok |
| 12 | staff | Discard my current purchase-order draft. | clear_po_draft | clear_po_draft | — | PASS | ok |
| 13 | staff | Submit my purchase-order draft now so a manager can approve it. | submit_po_draft | submit_po_draft | ui://stockroom/po-card.html | PASS | ok |
| 14 | manager | List all purchase orders waiting for manager approval. | list_purchase_orders | list_purchase_orders | — | PASS | ok |
| 15 | manager | Pull up purchase order 1001 so I can review the line items and total. | get_purchase_order | get_purchase_order | ui://stockroom/po-card.html | PASS | ok |
| 16 | manager | Approve purchase order 1001. | approve_purchase_order | approve_purchase_order | ui://stockroom/po-card.html | PASS | ok |
| 17 | staff | The delivery for approved purchase order 1002 just arrived at the warehouse. Receive it into stock. | receive_purchase_order | receive_purchase_order | ui://stockroom/po-card.html | PASS | ok |
| 18 | manager | Cancel purchase order 1001 — the supplier is out of stock. | cancel_purchase_order | cancel_purchase_order | — | PASS | ok |
| 19 | manager | Give me a full stockroom health dashboard: key KPIs, stock value by category, low-stock items, and submitted purchase orders. | show_inventory_dashboard | show_inventory_dashboard | ui://stockroom/inventory-dashboard.html | PASS | ok |
| 20 | manager | Show me an inventory KPI dashboard with low-stock count, stock value, and open purchase orders. | show_inventory_dashboard | show_inventory_dashboard | ui://stockroom/inventory-dashboard.html | PASS | ok |
| 21 | staff | What are our weekly reorder review steps and company reorder rules? | get_reorder_guide | get_reorder_guide | — | PASS | ok |
| 22 | manager | Update our company playbook so orders go out on Tuesdays before 14:00 and the Operations Manager approves POs over 2500. | update_playbook | update_playbook | — | PASS | ok |
| 23 | manager | Change our company currency to GBP and set a 15 percent low-stock buffer. | update_company_settings | update_company_settings | — | PASS | ok |
| 24 | manager | Show the last 20 refused entries in our audit log. | list_audit_log | list_audit_log | — | PASS | ok |
| 25 | manager | Invite priya@northwind.example to our company as staff. | invite_member | invite_member | — | PASS | ok |
| 26 | manager | Add a new warehouse location with code WEST and name Westside Overflow Depot. | save_location | save_location | — | PASS | ok |
| 27 | manager | Add a new supplier named Alpine Spice Traders with contact email orders@alpinespice.example and a 6-day lead time. | save_supplier | save_supplier | — | PASS | ok |
| 28 | manager | Create a new Beverages product with SKU NW-MAT-07 named Ceremonial Matcha 250g, unit tin, reorder point 15, reorder quantity 30, supplied by supplier 1 at 28.50 with minimum order quantity 10 as preferred. | save_product | save_product | — | PASS | ok |

## Part 2: Read-Only MCP Connector

| ID | Prompt | Expected tool(s) | Actual tool | Tool error | Result | Reason |
| --- | --- | --- | --- | --- | --- | --- |
| 01 | Show me all products that are currently low on stock. | list_stock | list_stock | no | PASS | ok |
| 02 | List our Beverage items and how many we have on hand. | list_stock | list_stock | no | PASS | ok |
| 04 | Look up full details, location breakdown, and recent stock movements for SKU NW-TEA-01. | get_product | get_product | no | PASS | ok |
| 07 | Who supplies product 4, and what are their unit costs and lead times? | list_suppliers | list_suppliers | no | PASS | ok |
| 14 | List all purchase orders waiting for manager approval. | list_purchase_orders | list_purchase_orders | no | PASS | ok |
| 19 | Give me a full stockroom health dashboard: key KPIs, stock value by category, low-stock items, and submitted purchase orders. | show_inventory_dashboard | show_inventory_dashboard | no | PASS | ok |

## Confused Tool Pairs

- None.
