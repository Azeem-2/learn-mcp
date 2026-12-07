# Intent-to-UI Map — Stockroom Sales Assistant (`learn-mcp-step-19`)

Stockroom's dashboard uses the **approved-parts** generative UI pattern: the model chooses the screen from the user's plain-language intent, and the server fills each section from the caller's verified company using the same query functions behind the individual tools. No raw SQL, HTML, company ID, or user ID is ever accepted.

## Composable Widget Library (`widgets/lib/`)

Every MCP Apps widget is built on five shared, host-themed components:

| Component | Role | Used by |
| --- | --- | --- |
| `KpiCards` | Grid of formatted headline metrics (`revenue`, `orders`, `units`, `average_order_value`, `active_customers`) | `Dashboard` (`kpis` section), `Report` summary header |
| `Chart` | Time-series column chart (`month`) or ranked horizontal bars (`product`, `customer`) with accessible `<details>` table | `SalesChart`, `Dashboard` (`chart` section) |
| `DataTable` | Scrollable, escaped data table with aligned numeric columns and optional footer actions | `OrdersTable`, `Chart` table toggle, `Report` breakdowns, `Dashboard` (`table` section) |
| `Form` | Sandbox-safe input container (plain buttons, no HTML `<form>`) with status and alert slots | `OrderForm` |
| `Report` | Status banner, KPI totals, and month/product/customer breakdowns for durable sales reports | `TaskStatus`, `Dashboard` (`report` section) |

## Ten Example Intents

| # | Example user intent | Tool(s) | Skill | `show_dashboard` sections | Widget |
| --- | --- | --- | --- | --- | --- |
| 1 | "How did we do last quarter?" | `show_dashboard` | `monthly-sales-review` (+ `company-playbook`) | `kpis` (`revenue`, `orders`, `units`, `average_order_value`), `chart` (`month`), `chart` (`product`) | `ui://stockroom/dashboard.html` |
| 2 | "Prepare our monthly sales review for Q2 2026." | `show_dashboard` (+ `get_company_settings` / `search_sales_policy` as needed) | `monthly-sales-review` (+ `company-playbook`) | `kpis` (`revenue`, `orders`, `average_order_value`, `active_customers`), `chart` (`month`), `chart` (`customer`), `table` (`limit: 10`) | `ui://stockroom/dashboard.html` |
| 3 | "Which products and customers drove our sales in H1 2026?" | `show_dashboard` | `monthly-sales-review` | `kpis` (`revenue`, `units`, `active_customers`), `chart` (`product`), `chart` (`customer`) | `ui://stockroom/dashboard.html` |
| 4 | "Check Harbor Market's orders this year alongside our customer breakdown." | `show_dashboard` | `monthly-sales-review` | `kpis` (`revenue`, `orders`), `chart` (`customer`), `table` (`customer: "Harbor"`, `limit: 15`) | `ui://stockroom/dashboard.html` |
| 5 | "Show our saved 2026 year-end report together with live KPIs and recent orders." | `show_dashboard` | `monthly-sales-review` | `report` (`year: 2026`), `kpis` (`revenue`, `orders`, `units`), `table` (`limit: 10`) | `ui://stockroom/dashboard.html` |
| 6 | "Show a revenue chart by product for Q2 2026." | `get_sales_summary` | — | — (single focused chart) | `ui://stockroom/sales-chart.html` |
| 7 | "Browse recent orders containing Saffron." | `list_orders` | — | — (cursor-paginated table) | `ui://stockroom/orders-table.html` |
| 8 | "I want to place a new order — open the order form." | `open_order_form` | — | — (interactive write form) | `ui://stockroom/order-form.html` |
| 9 | "Generate a multi-year sales report for 2025 to 2026 and track its progress." | `generate_sales_report`, `get_report_status` | — | — (live polling workflow status) | `ui://stockroom/task-status.html` |
| 10 | "Which customers have gone quiet, and what is our discount policy to win them back?" | `answer_business_question` (`quiet_customers`), `search_sales_policy` | `monthly-sales-review` | — (text + cited policy passages) | None |

## Interactive Dashboard Controls

Inside `ui://stockroom/dashboard.html`, users can adjust the screen without leaving the widget:

- **Date range (`From` / `To` + `Apply` / `Clear`):** calls `show_dashboard` again through `app.callServerTool` with the updated dates and reports the new range via `app.updateModelContext`.
- **Chart grouping (`By month` / `By product` / `By customer`):** calls `show_dashboard` again through `app.callServerTool` with the updated `groupBy` on that chart section and reports the change via `app.updateModelContext`.
- **Partial failure resilience:** each section runs inside its own Postgres savepoint within a single tenant transaction. If one section fails (for example, no saved report exists for that year), only that section shows an inline error while the remaining sections still render.

## When to Use Generative UI vs. Fixed UI or Text

- **Use `show_dashboard` (generative UI)** when the user asks an open-ended performance question that combines metrics, trends, rankings, orders, or a saved report in one glance.
- **Use a focused fixed widget** when the interaction needs dedicated controls: cursor pagination (`orders-table`), multi-line order entry (`order-form`), or live workflow polling (`task-status`).
- **Use plain text (no widget)** for single-answer diagnostics (`quiet_customers`, `price_changes`), policy citations (`search_sales_policy`), or write confirmations (`cancel_order`, `approve_report`).
