# Dashboard Manual Eval Pass — claude.ai, Claude Desktop, and ChatGPT

Run the 20 prompts from [`evals/dashboard.json`](./dashboard.json) against the deployed server in each client (and run the automated pass with `npm run evals:dashboard`). Record `Pass` or `Fail` in each client column, and verify that the expected sections and widget render cleanly and respect the host's light/dark theme. For prompts 01–12, also test changing the date range or a chart's grouping inside the widget and confirm the model acknowledges the updated view.

| ID | Role | Prompt | Expected tool(s) | Expected sections | Expected widget | claude.ai | Claude Desktop | ChatGPT | Notes |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 01 | manager | How did we do in Q2 2026 (2026-04-01 to 2026-06-30)? Show headline KPIs, our monthly trend, and revenue by product on one dashboard. | `show_dashboard` | `kpis`, `chart(month)`, `chart(product)` | `ui://stockroom/dashboard.html` | | | | |
| 02 | manager | Prepare a monthly sales review dashboard for Q2 2026 (2026-04-01 to 2026-06-30) with KPIs, monthly trend, top customers, and recent orders. | `show_dashboard` | `kpis`, `chart(month)`, `chart(customer)`, `table` | `ui://stockroom/dashboard.html` | | | | |
| 03 | manager | Build a revenue drivers dashboard for H1 2026 (2026-01-01 to 2026-06-30) combining headline KPIs with revenue charts by product and by customer. | `show_dashboard` | `kpis`, `chart(product)`, `chart(customer)` | `ui://stockroom/dashboard.html` | | | | |
| 04 | manager | Give me a dashboard for customer Harbor in 2026 (2026-01-01 to 2026-12-31) with KPIs, a customer revenue chart, and a table of Harbor's orders. | `show_dashboard` | `kpis`, `chart(customer)`, `table` | `ui://stockroom/dashboard.html` | | | | |
| 05 | manager | Show our saved 2026 year-end sales report alongside live KPIs and recent orders on one dashboard. | `show_dashboard` | `report(2026)`, `kpis`, `table` | `ui://stockroom/dashboard.html` | | | | |
| 06 | manager | Give me an executive KPI overview dashboard for 2026-01-01 to 2026-03-31 showing revenue, orders, units, and average order value. | `show_dashboard` | `kpis` | `ui://stockroom/dashboard.html` | | | | |
| 07 | manager | Show a product drill-down dashboard for Saffron from 2026-01-01 to 2026-06-30 with KPIs, revenue by product, and orders containing Saffron. | `show_dashboard` | `kpis`, `chart(product)`, `table` | `ui://stockroom/dashboard.html` | | | | |
| 08 | manager | Show a Q3 2026 dashboard (2026-07-01 to 2026-09-30) with KPIs and a monthly revenue chart. | `show_dashboard` | `kpis`, `chart(month)` | `ui://stockroom/dashboard.html` | | | | |
| 09 | staff | Show a sales check-in dashboard combining a monthly revenue chart and the 10 latest orders from 2026-01-01 to 2026-06-30. | `show_dashboard` | `chart(month)`, `table` | `ui://stockroom/dashboard.html` | | | | |
| 10 | manager | Show our saved 2025 sales report next to our 2026 monthly revenue trend on one dashboard. | `show_dashboard` | `report(2025)`, `chart(month)` | `ui://stockroom/dashboard.html` | | | | |
| 11 | manager | Show a dashboard of top customers and their recent orders across all dates. | `show_dashboard` | `chart(customer)`, `table` | `ui://stockroom/dashboard.html` | | | | |
| 12 | manager | Show our saved 2026 year-end report together with headline KPIs on a single dashboard. | `show_dashboard` | `report(2026)`, `kpis` | `ui://stockroom/dashboard.html` | | | | |
| 13 | manager | Show a single revenue chart by product from 2026-04-01 to 2026-06-30. | `get_sales_summary` | — | `ui://stockroom/sales-chart.html` | | | | |
| 14 | manager | Show just a monthly revenue chart from 2026-01-01 to 2026-06-30. | `get_sales_summary` | — | `ui://stockroom/sales-chart.html` | | | | |
| 15 | staff | Browse our recent orders for product Oil in a paginated table. | `list_orders` | — | `ui://stockroom/orders-table.html` | | | | |
| 16 | staff | I want to place a new order, open the order form so I can pick the customer and products. | `open_order_form` | — | `ui://stockroom/order-form.html` | | | | |
| 17 | manager | Generate a durable multi-year sales report covering 2025 through 2026. | `generate_sales_report` | — | `ui://stockroom/task-status.html` | | | | |
| 18 | manager | Check the progress of sales report run 22222222-2222-4222-8222-222222222222. | `get_report_status` | — | `ui://stockroom/task-status.html` | | | | |
| 19 | manager | Which customers have gone quiet and haven't ordered recently? | `answer_business_question` | — | — | | | | |
| 20 | staff | What is our company policy on discounts without manager approval? | `search_sales_policy` | — | — | | | | |
