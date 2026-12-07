# Client Validation — Stockroom Inventory

> **Draft for client review.** The scope and prices are proposals. Interview responses, client feedback, and acceptance results are pending.

## 1. Discovery Interview Notes (30 Minutes)

- **Business / contact name:** 
- **Business type (distributor / retailer / other):** 
- **Interview date:** 
- **Team size (staff / managers) and warehouse locations:** 

### Discovery Questions
1. **How do you track stock levels today?** (Spreadsheets, paper clipboards, POS, ERP?)
   - *Answer:* 
2. **Where do stockouts, over-ordering, or negative-count errors happen most often?**
   - *Answer:* 
3. **How do you decide what to reorder each week, and who checks supplier MOQs and lead times?**
   - *Answer:* 
4. **Who prepares purchase orders, and who has authority to approve or cancel them?**
   - *Answer:* 
5. **What happens when a delivery arrives — how is received stock entered and checked against the PO?**
   - *Answer:* 
6. **Which AI app(s) does your team already use (claude.ai, Claude Desktop, ChatGPT)?**
   - *Answer:* 
7. **What would make you trust (or refuse to use) an AI-connected stockroom tool?**
   - *Answer:* 

---

## 2. One-Page Proposal

### Problem Summary
- Working assumption to check in discovery. A small distributor using spreadsheets needs one place to check stock by location, decide what to reorder, and record deliveries once.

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
- Bulk catalog imports, dedicated databases, and self-serve billing.

### Rollout Timeline
- **Week 1:** Confirm the approval rules. Set up staff and manager accounts, a sample catalog, and opening counts for one location.
- **Week 2:** Run the five scenarios together on the live app and review any changes needed before expanding the pilot.

---

## 3. Proposed Price and Cost Breakdown

- **Proposed monthly fee:** $79 per company for up to 10 users and two locations, or $99 with initial catalog onboarding and quarterly playbook updates.
- **Optional one-time onboarding fee:** None in this draft. Initial catalog onboarding is included with the $99 monthly option.
- **Assumed monthly Cloudflare cost:** $5–$8 for the shared setup at the usage assumed in NOTES.md.
- **Assumed monthly Neon cost:** $19–$25 for the shared setup at the usage assumed in NOTES.md.
- **Client's reaction to the price:** Pending client review.

---

## 4. Live Demo Notes & Feedback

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
