# Tool & Widget Eval Results

- **Date:** 2026-12-07
- **Model:** `claude-opus-5-5`
- **How it ran:** Claude Code in print mode (`claude -p`), one fresh session per prompt on a Claude plan with no API key. Each session saw only this server's tools: no built-in tools, no other MCP server, no user or project settings. Only tools marked read-only could run; any other tool the model chose was refused before it reached the server. A connector prompt's one session is scored for both parts. A choice-only prompt stopped at its first tool, so its tokens aren't counted.
- **Overall pass rate:** 38/38 (100.0%) — PASS (threshold: 90%)
- **Part 1 (choice only):** 32/32 (100.0%)
- **Part 2 (read-only MCP connector):** 6/6 (100.0%)
- **Tokens used:** input 52, output 7,012, cache write 38,858, cache read 303,320

## Part 1: Tool Choice Only

| ID | Role | Prompt | Expected tool(s) | Actual tool | Expected widget | Result | Reason |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 01 | manager | Show a revenue chart by month from 2026-01-01 to 2026-06-30. | get_sales_summary | get_sales_summary | ui://stockroom/sales-chart.html | PASS | ok |
| 02 | manager | Break down revenue by product from 2026-04-01 to 2026-06-30 so we can compare top sellers. | get_sales_summary | get_sales_summary | ui://stockroom/sales-chart.html | PASS | ok |
| 03 | manager | Which customers have gone quiet and haven't ordered in a while? | answer_business_question | answer_business_question | — | PASS | ok |
| 04 | manager | Show our total revenue by city across all orders. | answer_business_question | answer_business_question | — | PASS | ok |
| 05 | manager | Why does the old flat spreadsheet give a different revenue by city than the normalized database? | compare_designs | compare_designs | — | PASS | ok |
| 06 | staff | Explain what tables, columns, and foreign keys exist in the sales database. | describe_schema | describe_schema | — | PASS | ok |
| 07 | staff | List orders for customer Harbor from 2026-01-01 to 2026-12-31. | list_orders | list_orders | ui://stockroom/orders-table.html | PASS | ok |
| 08 | staff | Open order 1005 and show every product, quantity, and price on it. | get_order | get_order | — | PASS | ok |
| 09 | staff | Look up the product ID and today's price for Saffron in our catalog. | list_catalog | list_catalog | — | PASS | ok |
| 10 | staff | A customer wants something for making a spicy curry. Which products in our range fit that need? | find_products | find_products | — | PASS | ok |
| 11 | staff | I want to place a new order, but I haven't picked the customer or items yet. Open the order form. | open_order_form | open_order_form | ui://stockroom/order-form.html | PASS | ok |
| 12 | staff | Create an order right now for customer ID 4 with 3 units of product ID 12. | create_order | create_order | — | PASS | ok |
| 13 | manager | Cancel order 1042 so it is left out of our sales totals. | cancel_order | cancel_order | — | PASS | ok |
| 14 | staff | Start a draft order for customer ID 2 and put 5 units of product ID 7 into it for now. | add_to_draft | add_to_draft | — | PASS | ok |
| 15 | staff | Submit my current draft order now. | submit_draft | submit_draft | — | PASS | ok |
| 16 | staff | Discard my current draft order completely. | clear_draft | clear_draft | — | PASS | ok |
| 17 | manager | Bulk import these historical orders from CSV: customer_id,product_id,quantity,order_date 1,2,4,2026-02-10 | bulk_import_orders | bulk_import_orders | — | PASS | ok |
| 18 | manager | Check the progress of bulk import 11111111-1111-4111-8111-111111111111. | get_import_status | get_import_status | — | PASS | ok |
| 19 | manager | Start a durable year-end sales report for 2026 so an admin can approve and publish it. | generate_sales_report, start_sales_report | start_sales_report | ui://stockroom/task-status.html | PASS | ok |
| 20 | manager | Generate a multi-year sales report covering 2024 through 2026. | generate_sales_report | generate_sales_report | ui://stockroom/task-status.html | PASS | ok |
| 21 | manager | Check the status of sales report run 22222222-2222-4222-8222-222222222222. | get_report_status | get_report_status | ui://stockroom/task-status.html | PASS | ok |
| 22 | manager | Yes, confirm the size check for multi-year sales report run 22222222-2222-4222-8222-222222222222 so it continues scanning. | confirm_sales_report | confirm_sales_report | — | PASS | ok |
| 23 | manager | Approve and publish finished sales report run 22222222-2222-4222-8222-222222222222. | approve_report | approve_report | — | PASS | ok |
| 24 | staff | What is our company policy on refunds for unopened boxes? | search_sales_policy | search_sales_policy | — | PASS | ok |
| 25 | manager | Show recent sales.threshold_reached business events from the last 30 days. | list_recent_events | list_recent_events | — | PASS | ok |
| 26 | manager | Show the company audit log entries where a tool call was refused. | list_audit_log | list_audit_log | — | PASS | ok |
| 27 | staff | Which companies do I belong to, and which one is this connection using? | list_my_companies | list_my_companies | — | PASS | ok |
| 28 | manager | List everyone in our company along with their email addresses and roles. | list_company_members | list_company_members | — | PASS | ok |
| 29 | manager | Change our company currency to EUR and raise the sales threshold to 25000. | update_company_settings | update_company_settings | — | PASS | ok |
| 30 | manager | Update our company playbook monthly sales target to 50000. | update_company_playbook | update_company_playbook | — | PASS | ok |
| 31 | staff | What plan is our company on and how many monthly tool calls do we have left? | get_my_plan | get_my_plan | ui://stockroom/plan-status.html | PASS | ok |
| 32 | manager | Upgrade our company to the Team plan so we get 5,000 monthly tool calls. | upgrade_plan | upgrade_plan | — | PASS | ok |

## Part 2: Read-Only MCP Connector

| ID | Prompt | Expected tool(s) | Actual tool | Tool error | Result | Reason |
| --- | --- | --- | --- | --- | --- | --- |
| 01 | Show a revenue chart by month from 2026-01-01 to 2026-06-30. | get_sales_summary | get_sales_summary | no | PASS | ok |
| 03 | Which customers have gone quiet and haven't ordered in a while? | answer_business_question | answer_business_question | no | PASS | ok |
| 07 | List orders for customer Harbor from 2026-01-01 to 2026-12-31. | list_orders | list_orders | no | PASS | ok |
| 10 | A customer wants something for making a spicy curry. Which products in our range fit that need? | find_products | find_products | no | PASS | ok |
| 24 | What is our company policy on refunds for unopened boxes? | search_sales_policy | search_sales_policy | no | PASS | ok |
| 31 | What plan is our company on and how many monthly tool calls do we have left? | get_my_plan | get_my_plan | no | PASS | ok |

## Confused Tool Pairs

- None.
