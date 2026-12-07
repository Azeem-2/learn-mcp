# Tool & Widget Eval Results

> **How this run was made.** No Anthropic API key was used, so `npm run evals` did not run. Instead, Claude Code subagents acted as the model under test:
> each loaded this step's real tool list from the deployed server (34 tools, through the claude.ai connector, signed in as Test A, an admin),
> saw only the prompts (never the expected tools), and chose one tool and its arguments per prompt. For the connector prompts they really called the tool,
> read-only tools only. Their answers were then scored with this folder's own `scoring.ts`. Differences from the API run: one agent answered every prompt
> in the same context rather than in fresh requests, the connector part ran through claude.ai's connector rather than the API's MCP connector, and no token counts were recorded.

- **Date:** 2026-12-07
- **Model:** `claude-opus-5-5 (Claude Code subagent)`
- **Overall pass rate:** 25/25 (100.0%) — PASS (threshold: 90%)
- **Part 1 (choice only):** 20/20 (100.0%)
- **Part 2 (read-only MCP connector):** 5/5 (100.0%)
- **Tokens used:** input 0, output 0, cache write 0, cache read 0

## Part 1: Tool Choice Only

| ID | Role | Prompt | Expected tool(s) | Actual tool | Expected widget | Result | Reason |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 01 | manager | How did we do in Q2 2026 (2026-04-01 to 2026-06-30)? Show headline KPIs, our monthly trend, and revenue by product on one dashboard. | show_dashboard | show_dashboard | ui://stockroom/dashboard.html | PASS | ok |
| 02 | manager | Prepare a monthly sales review dashboard for Q2 2026 (2026-04-01 to 2026-06-30) with KPIs, monthly trend, top customers, and recent orders. | show_dashboard | show_dashboard | ui://stockroom/dashboard.html | PASS | ok |
| 03 | manager | Build a revenue drivers dashboard for H1 2026 (2026-01-01 to 2026-06-30) combining headline KPIs with revenue charts by product and by customer. | show_dashboard | show_dashboard | ui://stockroom/dashboard.html | PASS | ok |
| 04 | manager | Give me a dashboard for customer Harbor in 2026 (2026-01-01 to 2026-12-31) with KPIs, a customer revenue chart, and a table of Harbor's orders. | show_dashboard | show_dashboard | ui://stockroom/dashboard.html | PASS | ok |
| 05 | manager | Show our saved 2026 year-end sales report alongside live KPIs and recent orders on one dashboard. | show_dashboard | show_dashboard | ui://stockroom/dashboard.html | PASS | ok |
| 06 | manager | Give me an executive KPI overview dashboard for 2026-01-01 to 2026-03-31 showing revenue, orders, units, and average order value. | show_dashboard | show_dashboard | ui://stockroom/dashboard.html | PASS | ok |
| 07 | manager | Show a product drill-down dashboard for Saffron from 2026-01-01 to 2026-06-30 with KPIs, revenue by product, and orders containing Saffron. | show_dashboard | show_dashboard | ui://stockroom/dashboard.html | PASS | ok |
| 08 | manager | Show a Q3 2026 dashboard (2026-07-01 to 2026-09-30) with KPIs and a monthly revenue chart. | show_dashboard | show_dashboard | ui://stockroom/dashboard.html | PASS | ok |
| 09 | staff | Show a sales check-in dashboard combining a monthly revenue chart and the 10 latest orders from 2026-01-01 to 2026-06-30. | show_dashboard | show_dashboard | ui://stockroom/dashboard.html | PASS | ok |
| 10 | manager | Show our saved 2025 sales report next to our 2026 monthly revenue trend on one dashboard. | show_dashboard | show_dashboard | ui://stockroom/dashboard.html | PASS | ok |
| 11 | manager | Show a dashboard of top customers and their recent orders across all dates. | show_dashboard | show_dashboard | ui://stockroom/dashboard.html | PASS | ok |
| 12 | manager | Show our saved 2026 year-end report together with headline KPIs on a single dashboard. | show_dashboard | show_dashboard | ui://stockroom/dashboard.html | PASS | ok |
| 13 | manager | Show a single revenue chart by product from 2026-04-01 to 2026-06-30. | get_sales_summary | get_sales_summary | ui://stockroom/sales-chart.html | PASS | ok |
| 14 | manager | Show just a monthly revenue chart from 2026-01-01 to 2026-06-30. | get_sales_summary | get_sales_summary | ui://stockroom/sales-chart.html | PASS | ok |
| 15 | staff | Browse our recent orders for product Oil in a paginated table. | list_orders | list_orders | ui://stockroom/orders-table.html | PASS | ok |
| 16 | staff | I want to place a new order, open the order form so I can pick the customer and products. | open_order_form | open_order_form | ui://stockroom/order-form.html | PASS | ok |
| 17 | manager | Generate a durable multi-year sales report covering 2025 through 2026. | generate_sales_report | generate_sales_report | ui://stockroom/task-status.html | PASS | ok |
| 18 | manager | Check the progress of sales report run 22222222-2222-4222-8222-222222222222. | get_report_status | get_report_status | ui://stockroom/task-status.html | PASS | ok |
| 19 | manager | Which customers have gone quiet and haven't ordered recently? | answer_business_question | answer_business_question | — | PASS | ok |
| 20 | staff | What is our company policy on discounts without manager approval? | search_sales_policy | search_sales_policy | — | PASS | ok |

## Part 2: Read-Only MCP Connector

| ID | Prompt | Expected tool(s) | Actual tool | Tool error | Result | Reason |
| --- | --- | --- | --- | --- | --- | --- |
| 01 | How did we do in Q2 2026 (2026-04-01 to 2026-06-30)? Show headline KPIs, our monthly trend, and revenue by product on one dashboard. | show_dashboard | show_dashboard | no | PASS | ok |
| 03 | Build a revenue drivers dashboard for H1 2026 (2026-01-01 to 2026-06-30) combining headline KPIs with revenue charts by product and by customer. | show_dashboard | show_dashboard | no | PASS | ok |
| 04 | Give me a dashboard for customer Harbor in 2026 (2026-01-01 to 2026-12-31) with KPIs, a customer revenue chart, and a table of Harbor's orders. | show_dashboard | show_dashboard | no | PASS | ok |
| 06 | Give me an executive KPI overview dashboard for 2026-01-01 to 2026-03-31 showing revenue, orders, units, and average order value. | show_dashboard | show_dashboard | no | PASS | ok |
| 15 | Browse our recent orders for product Oil in a paginated table. | list_orders | list_orders | no | PASS | ok |

## Confused Tool Pairs

- None.
