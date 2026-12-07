# Client Validation — Stockroom Inventory

> **Draft for client review.** Section 1 records a simulated interview with a wholesale and retail business owner. The proposal and prices are provisional. The live demo and client acceptance tests are pending.

## 1. Simulated Discovery Interview

- **Business / contact name:** Small wholesale and retail business (name not provided).
- **Business type:** Wholesale and retail groceries and household products.
- **Interview date:** No date supplied.
- **Team size and locations:** One owner, three managers, 14 staff, and two stock locations.
- **Operating volume:** About 450 active products, 25 regular suppliers, and 40–60 purchase orders a month.

### Discovery Questions
1. **How do you track stock levels today?** (Spreadsheets, paper clipboards, POS, ERP?)
   - *Answer:* We use Excel, a basic billing system, and a paper register in the warehouse. We count stock about once a week, but the records can fall behind.
2. **Where do stockouts, over-ordering, or negative-count errors happen most often?**
   - *Answer:* Fast sellers sometimes run out before we notice, and we sometimes over-order slow sellers. Staff can miss spreadsheet updates or forget to record damaged and expired goods. Physical counts don't always match, and it's hard to see which suppliers still owe us a delivery.
3. **How do you decide what to reorder each week, and who checks supplier MOQs and lead times?**
   - *Answer:* The warehouse manager checks stock, recent sales, and seasonal demand. Our purchasing manager uses WhatsApp or the phone to confirm supplier prices, minimum quantities, and lead times. We don't keep most of that information in one place. Suggestions for what to buy, how much, and from whom would help.
4. **Who prepares purchase orders, and who has authority to approve or cancel them?**
   - *Answer:* The purchasing manager prepares the order. The owner approves larger orders, and the operations manager can approve routine purchases within an agreed budget. Only the owner or an authorized manager can cancel an approved order. Most of those decisions happen on WhatsApp, so they're hard to track later.
5. **What happens when a delivery arrives — how is received stock entered and checked against the PO?**
   - *Answer:* Warehouse staff compare the delivery note with the purchase order, count what's there, and check for damaged, wrong, or missing items. They record what actually arrived, update Excel, and tell accounts. Keeping track of what's still owed after a partial delivery is a major problem.
6. **Which AI app(s) does your team already use (claude.ai, Claude Desktop, ChatGPT)?**
   - *Answer:* A few of us use ChatGPT for supplier emails, reports, Excel analysis, and drafting documents. We'd like to ask it what's low, what to reorder, what suppliers haven't delivered, or what came in today. It would also be useful to prepare a draft order, with a manager approving important actions.
7. **What would make you trust (or refuse to use) an AI-connected stockroom tool?**
   - *Answer:* We want reliable counts, a simple screen, useful low-stock alerts, reorder suggestions, staff permissions, manager approvals, and a complete stock history. Partial deliveries, Excel import and export, clear pricing, and private business data matter too. We'd stop using it if it placed orders without approval, sent too many alerts, let everyone change records, or marked incomplete orders as received.
8. **Would you be interested in seeing the app?**
   - *Answer:* Yes, with realistic sample data first. We'd like to see low stock, reorder recommendations, manager approvals, partial deliveries, and damaged goods. We want to spend less time updating records while keeping purchasing decisions with management.

---

## 2. One-Page Proposal

### Problem Summary
- Stock counts, supplier terms, and approvals are spread across Excel, a paper register, a billing system, and WhatsApp. The pilot would focus on identifying low stock, preparing orders for manager approval, and keeping a history of stock changes.

### In Scope
- Multi-tenant Stockroom Inventory MCP server connected to the client's chosen AI app(s)
- Roles (`staff` and `manager`) with OAuth sign-in and company isolation
- Live stock tracking via append-only movements (non-negative stock enforcement)
- Supplier catalog, conversational PO drafts (Durable Object), manager approval with separation of duties and confirmation, idempotent receiving, and cancellations
- Four interactive screens (`stock-table`, `reorder-form`, `po-card`, `inventory-dashboard`)
- Weekly reorder review skill + per-company playbook (with `get_reorder_guide` fallback)
- Append-only audit log and structured observability

### Out of Scope (Phase 1)
- POS and accounting integrations.
- Automatically sending purchase orders or scheduling supplier reminders.
- Partial receipts with remaining quantities per purchase order and spending-limit approval rules need further work. The current app records full-order receipts and uses staff and manager roles.
- Excel catalog import and export, automatic low-stock alerts, and automated seasonality-based reorder quantities are outside the proposed pilot. Staff can review low-stock items and record damaged stock as a movement.

### Rollout Timeline
- **Week 1:** Confirm the approval rules. Set up staff and manager accounts, a sample catalog, and opening counts for one location.
- **Week 2:** Run the five scenarios together on the live app and review any changes needed before expanding the pilot.

---

## 3. Proposed Price and Cost Breakdown

- **Proposed monthly fee:** The existing starting price is $79 for up to 10 users and two locations, or $99 with initial catalog onboarding and quarterly playbook updates. For this 18-person business, start with a pilot group of up to 10 users and quote full-team access separately once the rollout scope is agreed.
- **Optional one-time onboarding fee:** None in this draft. Initial catalog onboarding is included with the $99 monthly option.
- **Assumed monthly Cloudflare cost:** $5–$8 for the shared setup at the usage assumed in NOTES.md.
- **Assumed monthly Neon cost:** $19–$25 for the shared setup at the usage assumed in NOTES.md.
- **Client's reaction to the price:** Pending client review.

---

## 4. Live Demo Notes & Feedback

The owner is interested in a demo using realistic sample data. Show low stock, the reorder review, manager approval, full-order receiving, and recording damaged stock. Walk through the partial-delivery requirement before sizing a follow-up. The demo has yet to take place.

- **Demo date:** 
- **Client(s) present:** 
- **AI client used during demo (claude.ai / Claude Desktop / ChatGPT):** 
- **What worked well:** 
- **What confused them or needs improvement:** 
- **Follow-up actions agreed:** 

---

## 5. Five Draft Acceptance Tests

Use these scenarios to plan the live demo. Confirm the wording with the client and record **Passed** or **Failed** after they try each one.

| # | Draft scenario | Expected outcome | Client result | Notes |
| --- | --- | --- | --- | --- |
| 1 | Find items ready to reorder. | The stock list shows the expected low-stock items and current counts. | Pending | Compare with agreed sample counts. |
| 2 | Prepare a purchase order over several messages. | The signed-in staff member sees the same draft when they return. A colleague cannot see it. | Pending | Use two staff accounts. |
| 3 | Try to submit a purchase order below the supplier minimum. | The app refuses the order and explains which minimum applies. | Pending | Use a supplier with a known minimum. |
| 4 | Have staff and a manager try to approve a staff purchase order. | Staff are refused. A manager can approve it with the correct confirmation. | Pending | Use separate accounts. |
| 5 | Record the same delivery twice. | The first call updates stock. The second adds zero movements. | Pending | Compare stock counts after each call. |
