# Manual Eval Pass — claude.ai, Claude Desktop, and ChatGPT

Run the 30 prompts from [`evals/prompts.json`](./prompts.json) against the deployed server in each client. Record `Pass` or `Fail` in each client column, and check that any expected MCP Apps widget renders cleanly (the automated MCP connector run in `npm run evals` does not render widgets). For write or confirmation prompts, stop at the confirmation step or use a test company so real data is untouched.

**Results so far (6 December 2026):** prompts 01 and 27 were run in claude.ai and ChatGPT. Empty cells mean the prompt hasn't been run yet in that client.

| ID | Role | Prompt | Expected tool(s) | Expected widget | claude.ai | Claude Desktop | ChatGPT | Notes |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 01 | manager | Show a revenue chart by month from 2026-01-01 to 2026-06-30. | `get_sales_summary` | `ui://stockroom/sales-chart.html` | Pass | Not run | Pass | 6 Dec 2026: revenue chart widget, Jan–Jun 2026, 9,127.89, 119 orders (`claude.png`, `chatgpt.png`). ChatGPT's first try guessed snake_case parameter names and failed; the retry worked |
| 02 | manager | Break down revenue by product from 2026-04-01 to 2026-06-30 so we can compare top sellers. | `get_sales_summary` | `ui://stockroom/sales-chart.html` | | | | |
| 03 | manager | Which customers have gone quiet and haven't ordered in a while? | `answer_business_question` | — | | | | |
| 04 | manager | Show our total revenue by city across all orders. | `answer_business_question` | — | | | | |
| 05 | manager | Why does the old flat spreadsheet give a different revenue by city than the normalized database? | `compare_designs` | — | | | | |
| 06 | staff | Explain what tables, columns, and foreign keys exist in the sales database. | `describe_schema` | — | | | | |
| 07 | staff | List orders for customer Harbor from 2026-01-01 to 2026-12-31. | `list_orders` | `ui://stockroom/orders-table.html` | | | | |
| 08 | staff | Open order 1005 and show every product, quantity, and price on it. | `get_order` | — | | | | |
| 09 | staff | Look up the product ID and today's price for Saffron in our catalog. | `list_catalog` | — | | | | |
| 10 | staff | A customer wants something for making a spicy curry. Which products in our range fit that need? | `find_products` | — | | | | |
| 11 | staff | I want to place a new order, but I haven't picked the customer or items yet. Open the order form. | `open_order_form` | `ui://stockroom/order-form.html` | | | | |
| 12 | staff | Create an order right now for customer ID 4 with 3 units of product ID 12. | `create_order` | — | | | | |
| 13 | manager | Cancel order 1042 so it is left out of our sales totals. | `cancel_order` | — | | | | |
| 14 | staff | Start a draft order for customer ID 2 and put 5 units of product ID 7 into it for now. | `add_to_draft` | — | | | | |
| 15 | staff | Submit my current draft order now. | `submit_draft` | — | | | | |
| 16 | staff | Discard my current draft order completely. | `clear_draft` | — | | | | |
| 17 | manager | Bulk import these historical orders from CSV: `customer_id,product_id,quantity,order_date` / `1,2,4,2026-02-10` | `bulk_import_orders` | — | | | | |
| 18 | manager | Check the progress of bulk import 11111111-1111-4111-8111-111111111111. | `get_import_status` | — | | | | |
| 19 | manager | Start a durable year-end sales report for 2026 so an admin can approve and publish it. | `generate_sales_report`, `start_sales_report` | `ui://stockroom/task-status.html` | | | | |
| 20 | manager | Generate a multi-year sales report covering 2024 through 2026. | `generate_sales_report` | `ui://stockroom/task-status.html` | | | | |
| 21 | manager | Check the status of sales report run 22222222-2222-4222-8222-222222222222. | `get_report_status` | `ui://stockroom/task-status.html` | | | | |
| 22 | manager | Yes, confirm the size check for multi-year sales report run 22222222-2222-4222-8222-222222222222 so it continues scanning. | `confirm_sales_report` | — | | | | |
| 23 | manager | Approve and publish finished sales report run 22222222-2222-4222-8222-222222222222. | `approve_report` | — | | | | |
| 24 | staff | What is our company policy on refunds for unopened boxes? | `search_sales_policy` | — | | | | |
| 25 | manager | Show recent sales.threshold_reached business events from the last 30 days. | `list_recent_events` | — | | | | |
| 26 | manager | Show the company audit log entries where a tool call was refused. | `list_audit_log` | — | | | | |
| 27 | staff | Which companies do I belong to, and which one is this connection using? | `list_my_companies` | — | Pass | Not run | Pass | 6 Dec 2026: `list_my_companies` showed one company, Test A's company, as admin |
| 28 | manager | List everyone in our company along with their email addresses and roles. | `list_company_members` | — | | | | |
| 29 | manager | Change our company currency to EUR and raise the sales threshold to 25000. | `update_company_settings` | — | | | | |
| 30 | manager | Update our company playbook monthly sales target to 50000. | `update_company_playbook` | — | | | | |
