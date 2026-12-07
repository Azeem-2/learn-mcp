# Cross-Client Manual Test Plan — Stockroom Sales Assistant (`learn-mcp-step-20`)

Run this checklist against your deployed server in **claude.ai**, **Claude Desktop**, and **ChatGPT** (connected as a custom MCP server in ChatGPT Plugins). Use a dedicated test company for write and destructive tools so real company data is untouched.

## Setup and Smoke Checks

- [ ] `GET /health` returns HTTP `200` with `{"status":"ok","version":"1.2.0"}` and no secrets or tenant data.
- [ ] **claude.ai:** OAuth sign-in succeeds, company picker appears, and all tools/widgets load.
- [ ] **Claude Desktop:** OAuth sign-in succeeds, company picker appears, and all tools/widgets load.
- [ ] **ChatGPT:** Custom MCP server connects over OAuth, company picker appears, and tools load.

---

## Widgets (MCP Apps)

Test each widget in all three clients. Where a host does not render MCP Apps iframes, confirm the plain text fallback is clear and usable.

### 1. `orders-table` (`ui://stockroom/orders-table.html`)
- **Prompt:** `Show our recent orders in a table.`
- **Expected result:** Calls `list_orders`, renders the `orders-table` widget respecting host theme, and clicking **Load more** fetches the next page via `list_orders` with `nextCursor` (or shows a clean text table on hosts without MCP Apps).
- [ ] claude.ai
- [ ] Claude Desktop
- [ ] ChatGPT

### 2. `sales-chart` (`ui://stockroom/sales-chart.html`)
- **Prompt:** `Show a monthly revenue chart from 2026-01-01 to 2026-06-30.`
- **Expected result:** Calls `get_sales_summary` (`groupBy: "month"`), renders the `sales-chart` widget with revenue bars/points and total revenue matching the tool summary (or clean text summary fallback).
- [ ] claude.ai
- [ ] Claude Desktop
- [ ] ChatGPT

### 3. `order-form` (`ui://stockroom/order-form.html`)
- **Prompt:** `I want to place a new order, open the order form so I can pick the customer and products.`
- **Expected result:** Calls `open_order_form` without creating an order, renders `order-form` populated with the company's customers and products, and submitting the form calls `create_order` and displays the created order number.
- [ ] claude.ai
- [ ] Claude Desktop
- [ ] ChatGPT

### 4. `task-status` (`ui://stockroom/task-status.html`)
- **Prompt:** `Generate a year-end sales report for 2026 and show its progress.`
- **Expected result:** Calls `generate_sales_report` (and `get_report_status`), renders `task-status` showing live status (`running`, `waiting_for_confirmation`, `waiting_for_approval`, or `published`) with refresh control (or clean text fallback).
- [ ] claude.ai
- [ ] Claude Desktop
- [ ] ChatGPT

### 5. `dashboard` (`ui://stockroom/dashboard.html`)
- **Prompt:** `How did we do in Q2 2026 (2026-04-01 to 2026-06-30)? Show headline KPIs, our monthly trend, and revenue by product on one dashboard.`
- **Expected result:** Calls `show_dashboard` with `kpis`, `chart` (`month`), and `chart` (`product`), renders the composable `dashboard` widget respecting host theme, and changing the date range or a chart's grouping inside the widget calls `show_dashboard` again and updates the model context (or shows a clean text summary on hosts without MCP Apps).
- [ ] claude.ai
- [ ] Claude Desktop
- [ ] ChatGPT

### 6. `plan-status` (`ui://stockroom/plan-status.html`)
- **Prompt:** `Show our company's current plan and monthly tool-call usage.`
- **Expected result:** Calls `get_my_plan`, renders the compact `plan-status` widget showing current plan, monthly usage meter, and remaining calls with no checkout form inside it (and omits pricing/upgrade notes when `CHATGPT_LISTING=true`).
- [ ] claude.ai
- [ ] Claude Desktop
- [ ] ChatGPT

---

## Tools — Sales and Reporting

### 1. `describe_schema`
- **Prompt:** `Describe the tables, columns, primary keys, and foreign keys in our sales database.`
- **Expected result:** Calls `describe_schema` and lists the normalized tables plus `staging.flat_sales`, with no sales records returned.
- [ ] claude.ai
- [ ] Claude Desktop
- [ ] ChatGPT

### 2. `get_sales_summary`
- **Prompt:** `Compare our revenue by product from 2026-04-01 to 2026-06-30.`
- **Expected result:** Calls `get_sales_summary` with `groupBy: "product"` and the date range, returns total revenue and product rows, and renders `sales-chart` where supported.
- [ ] claude.ai
- [ ] Claude Desktop
- [ ] ChatGPT

### 3. `answer_business_question`
- **Prompt:** `Which customers have gone quiet and haven't ordered recently?`
- **Expected result:** Calls `answer_business_question` with `question: "quiet_customers"` and summarizes the returned rows for this company only.
- [ ] claude.ai
- [ ] Claude Desktop
- [ ] ChatGPT

### 4. `compare_designs`
- **Prompt:** `Why does the old flat spreadsheet give a different revenue by city than the normalized database?`
- **Expected result:** Calls `compare_designs` with `question: "revenue_by_city"` and explains the anomalies (`severalValuesInOneCell`, `customersWithSeveralCities`, `productsLostWithOneOrder`).
- [ ] claude.ai
- [ ] Claude Desktop
- [ ] ChatGPT

### 5. `show_dashboard`
- **Prompt:** `Prepare a monthly sales review dashboard for Q2 2026 (2026-04-01 to 2026-06-30) with KPIs, monthly trend, top customers, and recent orders.`
- **Expected result:** Calls `show_dashboard` with 1 to 4 structured sections (`kpis`, `chart`, `table`, or `report`), fills every section from this company only, renders `dashboard` where supported (and returns a clear text summary otherwise), and keeps rendering working sections if one section fails (e.g. a missing saved year report).
- [ ] claude.ai
- [ ] Claude Desktop
- [ ] ChatGPT

---

## Tools — Orders and Catalog

### 5. `list_orders`
- **Prompt:** `List the latest 10 orders for our company, newest first.`
- **Expected result:** Calls `list_orders`, returns paginated order summaries with `nextCursor` when more exist, and renders `orders-table` where supported.
- [ ] claude.ai
- [ ] Claude Desktop
- [ ] ChatGPT

### 6. `get_order`
- **Prompt:** `Open order 1001 and show every product, quantity, and unit price on it.`
- **Expected result:** Calls `get_order` with `orderId: 1001` and returns the full order items and total (or a clear not-found message if that ID does not exist in this company).
- [ ] claude.ai
- [ ] Claude Desktop
- [ ] ChatGPT

### 7. `list_catalog`
- **Prompt:** `Look up the customer and product IDs and today's prices in our catalog.`
- **Expected result:** Calls `list_catalog` and lists this company's customers (with cities) and products (with prices).
- [ ] claude.ai
- [ ] Claude Desktop
- [ ] ChatGPT

### 8. `open_order_form`
- **Prompt:** `Open the order form so I can pick a customer and products.`
- **Expected result:** Calls `open_order_form` without writing anything and shows the `order-form` widget (or lists catalog options in text).
- [ ] claude.ai
- [ ] Claude Desktop
- [ ] ChatGPT

### 9. `create_order`
- **Prompt:** `Create an order right now for customer ID 1 with 2 units of product ID 1.`
- **Expected result:** Calls `create_order`, creates the order at today's catalog price, and returns the new `orderId` and calculated total.
- [ ] claude.ai
- [ ] Claude Desktop
- [ ] ChatGPT

### 10. `cancel_order`
- **Prompt:** `Cancel the test order I just created so it is excluded from sales totals.`
- **Expected result:** Calls `cancel_order` (admin only), asks for confirmation by typing the order number (via elicitation form or two-call confirmation token), and marks the order cancelled only after confirmation.
- [ ] claude.ai
- [ ] Claude Desktop
- [ ] ChatGPT

---

## Tools — Draft Orders (Per-User State)

### 11. `add_to_draft`
- **Prompt:** `Start a draft order for customer ID 1 and add 3 units of product ID 1.`
- **Expected result:** Calls `add_to_draft` and confirms the draft holds customer 1 and product 1 (qty 3).
- [ ] claude.ai
- [ ] Claude Desktop
- [ ] ChatGPT

### 12. `view_draft`
- **Prompt:** `Show my current draft order with names and today's prices.`
- **Expected result:** Calls `view_draft` and displays the resolved customer name, product name, unit price, line total, and draft total.
- [ ] claude.ai
- [ ] Claude Desktop
- [ ] ChatGPT

### 13. `clear_draft`
- **Prompt:** `Discard my current draft order.`
- **Expected result:** Calls `clear_draft`, requires typing `clear` to confirm (elicitation or two-call fallback), and empties the draft only after confirmation.
- [ ] claude.ai
- [ ] Claude Desktop
- [ ] ChatGPT

### 14. `submit_draft`
- **Prompt:** `Add customer ID 1 and 1 unit of product ID 1 to my draft, then submit my draft order.`
- **Expected result:** Calls `add_to_draft` then `submit_draft`, saves the order in Postgres, returns the new `orderId`, and clears the draft.
- [ ] claude.ai
- [ ] Claude Desktop
- [ ] ChatGPT

---

## Tools — Bulk Imports (Queues)

### 15. `bulk_import_orders`
- **Prompt:** `Bulk import this historical CSV: customer_id,product_id,quantity,order_date\n1,1,2,2026-02-10`
- **Expected result:** Calls `bulk_import_orders` (admin only), asks for confirmation by typing `import` while showing the exact monthly-limit share, reserves that confirmed call weight once right before queueing (refusing cleanly and starting nothing if it does not fit in remaining calls), and after confirmation queues the job and returns an `importId` with `status: "running"`.
- [ ] claude.ai
- [ ] Claude Desktop
- [ ] ChatGPT

### 16. `get_import_status`
- **Prompt:** `Check the status of the bulk import ID just returned.`
- **Expected result:** Calls `get_import_status` and reports `status: "finished"` with `doneRows: 1`, `failedRows: 0`, and `finished: true`.
- [ ] claude.ai
- [ ] Claude Desktop
- [ ] ChatGPT

---

## Tools — Durable Sales Reports (Workflows & Tasks)

### 17. `start_sales_report`
- **Prompt:** `Start a year-end sales report for 2026 using start_sales_report.`
- **Expected result:** Calls `start_sales_report`, returns a `runId` immediately with `status: "running"`, and starts the Workflow.
- [ ] claude.ai
- [ ] Claude Desktop
- [ ] ChatGPT

### 18. `generate_sales_report`
- **Prompt:** `Generate a multi-year sales report covering 2025 through 2026.`
- **Expected result:** Calls `generate_sales_report`, confirms the exact monthly-limit share and reserves that call weight once right before starting (refusing cleanly without starting a workflow if remaining quota is too low), returns an MCP task (or `runId` fallback) and `task-status` widget, counts orders, and pauses at `waiting_for_confirmation`.
- [ ] claude.ai
- [ ] Claude Desktop
- [ ] ChatGPT

### 19. `get_report_status`
- **Prompt:** `Check the status of that sales report run.`
- **Expected result:** Calls `get_report_status`, returns current status, step, order count (or summary once saved), and renders `task-status` where supported.
- [ ] claude.ai
- [ ] Claude Desktop
- [ ] ChatGPT

### 20. `confirm_sales_report`
- **Prompt:** `Confirm the size check for that multi-year sales report so it continues running.`
- **Expected result:** Calls `confirm_sales_report` with `confirm: true` (or answers the MCP Task elicitation), resuming the Workflow until `waiting_for_approval`.
- [ ] claude.ai
- [ ] Claude Desktop
- [ ] ChatGPT

### 21. `approve_report`
- **Prompt:** `Approve and publish the finished sales report run.`
- **Expected result:** Calls `approve_report` (admin only), requires typing `approve` to confirm, and transitions the report to `published`.
- [ ] claude.ai
- [ ] Claude Desktop
- [ ] ChatGPT

---

## Tools — Events

### 22. `list_recent_events`
- **Prompt:** `Show our company's recent order.created business events from the last 30 days.`
- **Expected result:** Calls `list_recent_events` with `name: "order.created"` and lists recent outbox events for this company only, newest first.
- [ ] claude.ai
- [ ] Claude Desktop
- [ ] ChatGPT

---

## Tools — Knowledge and Semantic Search

### 23. `search_sales_policy`
- **Prompt:** `What is our company policy on discounts without approval?`
- **Expected result:** Calls `search_sales_policy`, cites document name and line number from returned passages, and abstains cleanly when asked an unrelated question.
- [ ] claude.ai
- [ ] Claude Desktop
- [ ] ChatGPT

### 24. `find_products`
- **Prompt:** `A customer wants something for making a spicy curry. Which products fit that need?`
- **Expected result:** Calls `find_products`, returns up to 3 semantically matching products from this company's catalog with prices and similarity scores.
- [ ] claude.ai
- [ ] Claude Desktop
- [ ] ChatGPT

### 25. `add_policy_document`
- **Prompt:** `Save a policy document named test-shipping with one rule: "Standard shipping takes 3 business days."`
- **Expected result:** Calls `add_policy_document` (admin only), requires typing `test-shipping` to confirm, embeds the rule, and saves it so `search_sales_policy` can find it.
- [ ] claude.ai
- [ ] Claude Desktop
- [ ] ChatGPT

---

## Tools — Company, Playbook, and Audit

### 26. `list_my_companies`
- **Prompt:** `Which companies do I belong to, and which one is this connection using?`
- **Expected result:** Calls `list_my_companies`, shows each company and role, marks the active connection (`connected: true`), and notes that switching requires reconnecting.
- [ ] claude.ai
- [ ] Claude Desktop
- [ ] ChatGPT

### 27. `list_company_members`
- **Prompt:** `List everyone in our company with their emails and roles.`
- **Expected result:** Calls `list_company_members` (admin only), returns this company's members only, and refuses plain members with `403 Forbidden`.
- [ ] claude.ai
- [ ] Claude Desktop
- [ ] ChatGPT

### 28. `invite_member`
- **Prompt:** `Create a member invitation for colleague@example.com.`
- **Expected result:** Calls `invite_member` (admin only), returns an invitation link and expiry without sending email.
- [ ] claude.ai
- [ ] Claude Desktop
- [ ] ChatGPT

### 29. `remove_member`
- **Prompt:** `Remove colleague@example.com from our company.`
- **Expected result:** Calls `remove_member` (admin only), requires typing the email address to confirm, refuses removing the sole admin, and revokes access on the next call when a real member is removed.
- [ ] claude.ai
- [ ] Claude Desktop
- [ ] ChatGPT

### 30. `get_company_settings`
- **Prompt:** `Show our company's currency, fiscal year start month, and sales threshold.`
- **Expected result:** Calls `get_company_settings` and returns the three settings for this company.
- [ ] claude.ai
- [ ] Claude Desktop
- [ ] ChatGPT

### 31. `update_company_settings`
- **Prompt:** `Update our company sales threshold to 15000.`
- **Expected result:** Calls `update_company_settings` (admin only), saves the updated threshold, and returns the updated settings.
- [ ] claude.ai
- [ ] Claude Desktop
- [ ] ChatGPT

### 32. `update_company_playbook`
- **Prompt:** `Update our company playbook monthly sales target to 50000.`
- **Expected result:** Calls `update_company_playbook` (admin only), saves the playbook, and reflects it in `skill://stockroom/company-playbook/SKILL.md` for this company only.
- [ ] claude.ai
- [ ] Claude Desktop
- [ ] ChatGPT

### 33. `list_audit_log`
- **Prompt:** `Show our company's 10 most recent audit log entries.`
- **Expected result:** Calls `list_audit_log` (admin only), returns newest-first entries with `actor`, `tool`, `result`, `requestId`, and timestamp — never tool arguments, secrets, or another company's rows.
- [ ] claude.ai
- [ ] Claude Desktop
- [ ] ChatGPT

---

## Tools — Billing and Usage

### 34. `get_my_plan`
- **Prompt:** `What plan is our company on, and how many monthly tool calls have we used?`
- **Expected result:** Calls `get_my_plan` (works even after the monthly limit is reached), shows the company's live plan (`Free`, `Team`, or `Business`) and current UTC month usage in `plan-status`, and omits pricing/upgrade text when `CHATGPT_LISTING=true`.
- [ ] claude.ai
- [ ] Claude Desktop
- [ ] ChatGPT

### 35. `upgrade_plan`
- **Prerequisite (Stripe test dashboard):** Switch on Stripe's **Customer Billing Portal** once in the Stripe test dashboard, and configure the `POST /stripe/webhook` endpoint to send these 6 events: `checkout.session.completed`, `checkout.session.async_payment_succeeded`, `checkout.session.async_payment_failed`, `customer.subscription.created`, `customer.subscription.updated`, and `customer.subscription.deleted`.
- **Prompt:** `Upgrade our company to the Team plan.` (then, once Team is active: `Upgrade our company to the Business plan.`)
- **Expected result:** Calls `upgrade_plan` (admin/owner only; refused for plain members, and **not registered at all** when `CHATGPT_LISTING=true`, where no tool, widget, or text shows prices, upgrade hints, or Stripe links). For a company without a live subscription, expires any older open Checkout sessions first (refusing if one is already complete) and opens Stripe test-mode Checkout outside chat via URL-mode elicitation (or plain link fallback). For a company that already has a live subscription (`active`, `trialing`, or `past_due`), opens Stripe's Billing Portal instead (with a subscription-update flow when `active`/`trialing`). Never changes the plan until `POST /stripe/webhook` verifies Stripe's signature and payment status, and reflects the updated plan on the next `get_my_plan` call.
- [ ] claude.ai
- [ ] Claude Desktop
- [ ] ChatGPT
