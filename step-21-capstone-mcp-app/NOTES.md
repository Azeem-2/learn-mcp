https://learn-mcp-step-21.translate-worker.workers.dev/mcp

# Step 21 — Capstone: Stockroom Inventory

**Status:** DEPLOYED on 4 December 2026 (production only). Tested in Claude and ChatGPT on 6 and 7 December 2026 (`claude.png`, `claude-stock.png`, `claude-po-card.png`, `claude-approve-confirm.png`, `claude-approved.png`, `chatgpt.png`, `chatgpt-reorder-form.png`, `chatgpt-po-card.png`).

## About this step

- **Personal explanation:** I built Stockroom Inventory for checking stock, preparing purchase orders, getting manager approval, and receiving deliveries. Stock comes from a history of movements, and repeated receiving calls can't add the same delivery twice.
- **Done when:** Both chat clients showed inventory screens, and the concurrent Neon test let only one of eight requests take the available stock. The live staff and manager approval checks and client acceptance are still pending.
- **Learning goal:** I wanted to put the core pieces together and pick extras that solve everyday inventory problems.
- **Your choices:** I'd keep the weekly reorder skill and company playbook so staff have one review process, and the Durable Object so each person's draft survives multiple messages. I'd stick with exact SKU lookup and manual approval and receiving for this first version. I'd also invoice early clients directly. My starting app price would be $79 per company per month, or $99 with catalog onboarding and quarterly playbook updates, subject to what the pilot shows.
- **[`CLIENT.md`](CLIENT.md):** The draft proposal, pricing, and five scenarios are in [CLIENT.md](CLIENT.md). The interview, demo feedback, and client-run results still need to be recorded.
- **Required reading:** I'd start with a weekly reorder review for a small food distributor that tracks stock in spreadsheets. I'd charge a pilot price of $75 per completed review. Each review would include a checked low-stock list, suggested quantities using supplier minimums and lead times, and purchase orders ready for the manager to review. I'd measure review time on the first few deliveries to see whether that price covers the work. [Sell the work, not the software](https://agentfactory.panaversity.org/from-skills-to-income/sell-the-work-not-the-software/)
- **Demo video link** (up to three minutes):
- **Project defence link:**

## Test results (4 December 2026, local)

| Check | Result |
| --- | --- |
| Typecheck, architecture check and config check | PASSED |
| `npm test` | PASSED, 134 tests |
| The four screens in a test browser, light, dark and narrow | PASSED |
| Planted bugs: negative stock, a manager approves their own order, staff approve, an order below the supplier's minimum, the stock list shows another company, staff edit the catalogue, a former member's name is shown, colleagues share a draft | PASSED, 8 of 8 caught (one only after a test was added) |
| The lock that stops two people taking the same stock at the same moment, on Neon: 8 requests at once, where only one could succeed. Run twice | PASSED, 4 December 2026 |
| Two test people signed in to the deployed server, from two companies. Each saw only their own stock | PASSED, 4 December 2026 |
| A staging environment, and the cross-tenant check against it before release | PASSED on 7 December 2026. Staging runs at `learn-mcp-step-21-staging.learn-mcp-azeem-3.workers.dev` on a separate Cloudflare account (the first three accounts had used all 10 free Hyperdrive configs), with its own D1 sign-in database, its own Hyperdrive config (caching off) and its own Neon database, `stockroom_inventory_staging`, on a branch that serves nothing else; `stockroom_app` may connect only to that database there. Test A's and Test B's staging companies got the Northwind and Harbor demo data. `npm run test:staging` printed "Staging cross-tenant isolation check PASSED across all read-only tools, PO drafts, skills, and audit rows." |
| `npm audit`, and a dry run of both environments | PASSED |
| Claude, 6 December 2026 | PASSED: "How is the stockroom doing?" called `show_inventory_dashboard` and drew the dashboard: 6 SKUs, 3 low, stock value 3,800.00, 2 open purchase orders, 1 waiting for approval (PO 1001, Highland Leaf Co.), stock by category, and the items at or below their reorder point |
| ChatGPT, 6 December 2026 | PASSED: "What is running low?" called `list_stock` (`lowStockOnly: true`) and drew the low-stock table: Assam tea (15 of 28), olive oil (12 of 17) and green cardamom (14 of 22), each already on order |
| ChatGPT, the reorder form | PASSED on 6 December 2026: "I want to reorder from Highland Leaf" called the open reorder form tool and drew the "New purchase order" form for Highland Leaf Co. (lead time 5 days, estimated total 870.00). It was not submitted, and no purchase order was created (`chatgpt-reorder-form.png`) |
| The eval set (28 prompts) on staging, through Claude Code | PASSED on 8 December 2026 with 31 of 34 (91.2%), just above the 90% baseline; run with `npm run evals -- --via=claude-code` (`evals/claude-code.ts`): one fresh Claude Code session (`claude -p`, `claude-opus-5-5`, effort low) per prompt on the Claude plan, with no API key, signed in to the server as Test A and seeing only its tools. Only read-only tools could run, so any other tool the model chose was refused before it reached the server; the audit log afterwards showed only read-only calls (`evals/results.md`). Two real misses, each the same in two reruns: prompt 02 ("List our Beverage items...") sent `category: "Beverage"`, but the filter needs the exact name "Beverages", so nothing came back and the model retried without a filter (a miss in both parts). Prompt 22 read the playbook with `get_reorder_guide` before calling `update_playbook`, and the eval counts only the first tool. An earlier run on 7 December by Claude Code subagents, all prompts in one context, scored 34 of 34 and missed both |
| Claude, the purchase-order card and approving as a manager | PASSED on 7 December 2026: "show me purchase order 1001" called `get_purchase_order` and drew the PO card (Highland Leaf Co., 1,780.00, submitted, waiting for manager approval). "Approve purchase order 1001" asked for confirmation (type "1001"); after it was typed, `approve_purchase_order` approved it, and the card showed "Approved, ready to receive", approved by Test A. Claude noted that the server checked the role itself, not the user's claim (`claude-po-card.png`, `claude-approve-confirm.png`, `claude-approved.png`) |
| Claude, low stock | PASSED on 7 December 2026: "what's running low?" called `list_stock` and drew the low-stock table (3 items, each already on order) (`claude-stock.png`) |
| ChatGPT, the purchase-order card | PASSED on 7 December 2026: "Show me purchase order 1001" called `get_purchase_order` and drew the same card, now approved by Test A (`chatgpt-po-card.png`) |
| Approving PO 1001 as staff (refused), and `npm run evals` through the Claude API (needs an API key) | NOT RUN |

## Set it up

1. Create a new Neon project or branch, a D1 database and one Hyperdrive config (caching off) per environment, and put their IDs in `wrangler.jsonc`.
2. Run the migrations, then set the secrets `BETTER_AUTH_SECRET` and `REQUEST_STATE_SECRET`.
3. Follow [`RELEASE.md`](RELEASE.md) to deploy.

## Test in Claude and ChatGPT after deploying

| Ask | Expect |
| --- | --- |
| "How is the stockroom doing?" | The dashboard |
| "What is running low?" | The stock table |
| "I want to reorder from Highland Leaf." | The reorder form |
| "Approve purchase order 1001." as staff, then as a manager | Refused, then a confirmation and the order card |

Screenshots: `claude.png` and `chatgpt.png`, showing at least three different screens.

## Prepare your defence

Follow one order through the code: `submit_po_draft` in `src/tools/draft.ts`, `insertPurchaseOrderFromDraft` in `src/purchase-orders.ts`, then `approve_purchase_order`. For tenant isolation, read `src/tenant.ts` and `db/migrations/0002_row_level_security.sql`.

Questions to practise: Why is stock a sum of movements and not a number in a column? What stops one delivery from being added twice? Why does the draft live in a Durable Object? What still protects a company if a query forgets its `org_id`? Why did you leave the other extras out?

**Stockroom Inventory** is a multi-tenant remote MCP App for small distributors and retailers. Warehouse staff and managers run daily stock counts, supplier lookups, purchase-order drafts, approvals, receiving, and KPI reviews directly inside **claude.ai**, **Claude Desktop**, and **ChatGPT** (custom MCP server).

## Architecture

```mermaid
flowchart LR
  Clients["AI Clients (claude.ai, Claude Desktop, ChatGPT)"] -->|Streamable HTTP + OAuth Bearer| Worker["Cloudflare Worker (src/index.ts)"]
  Worker -->|"Sign-in, OAuth, Roles"| Auth["Better Auth + D1 (AUTH_DB)"]
  Worker -->|"Per-user PO Draft, Rate Limits, Spent Confirmations"| DO["Durable Object (UserState)"]
  Worker -->|"Tenant Transaction (SET LOCAL app.tenant_id)"| HD["Cloudflare Hyperdrive (Caching Off)"]
  HD -->|"stockroom_app (NOBYPASSRLS)"| Neon["Neon Postgres (3NF + Forced RLS)"]
  Worker -->|"Bundled ui:// MCP Apps"| Widgets["React Widgets (stock-table, reorder-form, po-card, inventory-dashboard)"]
  Worker -->|"Skills over MCP + get_reorder_guide Fallback"| Skills["weekly-reorder-review + company-playbook"]
  Worker -->|"JSON Logs + OpenTelemetry Spans"| Obs["Cloudflare Workers Logs & Traces"]
```

### Core Boundaries
- **One Worker, one Neon database per environment (staging and production):** every business table carries `org_id` with `ENABLE` and `FORCE ROW LEVEL SECURITY`. The Worker connects as `stockroom_app` (`NOBYPASSRLS`) via one Hyperdrive binding (query caching off).
- **Roles (`staff` and `manager`):** mapped from D1 `member.role` (`admin`/`owner`/`manager` -> `manager`; `member` -> `staff`) on every request. Managers cannot self-approve a purchase order they submitted unless they are the company's only manager.
- **Append-only stock ledger:** `stock_movements` is the only way stock changes. Current stock is always `SUM(quantity_delta)`, protected by a transaction-scoped advisory lock and `BEFORE INSERT` trigger so stock can never go negative, even under concurrent movements.
- **Four intent-driven screens (`ui://`):** `stock-table`, `reorder-form`, `po-card`, and `inventory-dashboard`.

## Chosen Extras (Exactly Two)

### 1. Know-how — Skills over MCP + Per-Company Playbook (Step 10)
- **Client need:** Small distributors run a weekly reorder review with company-specific rules (minimum order quantities, ordering cut-off days, spend approvers). Without a shared procedure and company playbook, staff repeat those rules in every chat and get inconsistent order proposals.
- **Why something simpler isn't enough:** Putting company rules into static tool descriptions leaks one company's rules to others and cannot be updated by managers without redeploying code. Storing rules only in chat history is lost when a new chat starts or another worker logs in. Skills over MCP delivers the shared `weekly-reorder-review` procedure plus a private, `cacheScope: "private"` `company-playbook` per company, while `get_reorder_guide` provides an identical fallback for clients without Skills support.
- **Running cost:** **$0 incremental.** The shared `SKILL.md` is bundled inside the Worker, and each company's playbook is a single small row in the existing Neon `company_playbooks` table.

### 2. Consistent per-user state — Durable Objects (Step 11)
- **Client need:** Warehouse staff build a purchase order across several chat messages while walking aisles or checking suppliers, and the server must enforce strict per-user rate limits (120 reads/min, 20 writes/min) and single-use confirmation replay protection across stateless Worker isolates.
- **Why something simpler isn't enough:** Worker memory is wiped between isolates and never shared across edge locations. Workers KV is eventually consistent (up to 60 seconds stale), so simultaneous draft edits can overwrite each other and burst calls can slip past rate limits or replay a spent confirmation. Writing every half-finished draft edit and every rate-limit tick to Neon adds database load and latency. A SQLite-backed Durable Object (`UserState`, keyed strictly as `org:<orgId>:user:<userId>`) serializes every user's draft edits, rate-limit window, and spent confirmation IDs cleanly, and deletes its storage via alarm after 24 hours of inactivity.
- **Running cost:** $0 during the pilot, because the server runs on the Workers Free plan, which includes SQLite-backed Durable Objects. A paying client should move to the Workers Paid plan (**$5/month** base, including 1M Durable Object requests and 400K GB-s/month), because the Free plan's 10 ms CPU limit sometimes refuses requests (see step 18). For 50 small companies making ~50K calls/month in total, usage stays well inside that allowance, roughly **$0–$1/month** overage at higher volume.

## Extras Left Out (Why Not Needed Now)

- **Reference data and starter prompts (Resources & Prompts, step 3):** Tools (`list_stock`, `list_suppliers`) and the `weekly-reorder-review` skill already cover catalog lookups and weekly workflows without adding rarely used MCP Prompts.
- **Company sign-in / SSO (step 4):** Small distributors and independent retailers typically do not run Okta or Entra ID; email/password sign-in with OAuth and verified invitations fits their team size.
- **Enterprise tier / dedicated Neon database (step 7):** Target buyers are small businesses comfortable with shared tables protected by forced PostgreSQL row-level security; a dedicated database adds ops overhead they won't pay for yet.
- **Search by meaning / pgvector (step 8):** Stockroom workers look up exact SKUs, product names, categories, and suppliers; SQL `ILIKE` and exact filters are deterministic and need no embedding pipeline or Workers AI calls.
- **Fast, slightly stale data / Workers KV (steps 2–4, 7):** Company settings are read directly from Neon inside the tenant transaction, keeping settings immediately consistent and eliminating a KV namespace to provision and invalidate.
- **Background work / Queues (step 12):** Catalogs have tens to a few hundred SKUs (the interviewed business has about 450). Loading them is a one-off job per company, done with a migration script during onboarding, not a recurring high-volume import. The Excel import the client asked for (`CLIENT.md`) is planned for phase 2, and the step 12 queue is the way to add it then.
- **Multi-step job with waiting / Workflows (step 13):** Purchase-order approvals and delivery receipts are discrete human actions (`approve_purchase_order`, `receive_purchase_order`) rather than automated multi-day waiting loops.
- **Long-running work / MCP Tasks (step 14):** Every inventory query and PO transition completes well under a second, so asynchronous task polling is unnecessary complexity.
- **Telling the client when something happens / Events (step 15):** Staff check low stock and pending POs interactively during shifts and weekly reviews rather than maintaining webhook listeners.
- **Self-serve plans and billing / Stripe (step 20):** Early client deployments are invoiced monthly per company rather than self-serve credit-card checkout.
- **Directory listing (step 20):** The product is deployed and sold directly to distributors first; directory packaging comes once early clients validate workflows.

## Setup Steps for a New Client

1. **Create the company & first manager:**
   - Have the client's Operations Manager connect to the live `/mcp` URL from claude.ai, Claude Desktop, or ChatGPT, create an account, and complete OAuth consent (this creates their company and assigns them the `manager` role).
2. **Load initial catalog (in chat or demo copy):**
   - For a trial company, run `npm run db:copy-demo -- <orgId> stockroom-northwind` (or `stockroom-harbor`) with `DATABASE_URL` set to the environment's Neon owner URL.
   - For a live client, have the manager create warehouse locations (`save_location`), suppliers (`save_supplier`), and products with supplier prices (`save_product`), then record opening counts via `record_stock_movement` with `reason: "adjustment"`.
3. **Configure settings and playbook in chat:**
   - Ask the manager to run `update_company_settings` (currency, low-stock buffer %, default lead time) and `update_playbook` (reorder rules, approver rules, ordering window).
4. **Invite staff and a second manager:**
   - The manager runs `invite_member` for each stockroom worker (`role: "staff"`) and backup approver (`role: "manager"`) and shares the returned invitation links.
5. **Verify isolation and permissions:**
   - Have a `staff` member verify they can check stock, build a PO draft, and receive an approved PO, and confirm they receive `403 Forbidden` on `approve_purchase_order` and `list_audit_log`.

## Known Limits & Fallbacks

- **Clients without MCP Skills support:** Call `get_reorder_guide` to receive the exact `weekly-reorder-review` procedure and the company's rendered playbook as structured JSON and markdown text.
- **Clients without MCP Apps (`ui://` widgets):** Every widget tool returns both a concise text summary and a compact JSON text block alongside `structuredContent`, so text-only clients remain fully functional.
- **Clients without form elicitation:** `approve_purchase_order`, `cancel_purchase_order`, `clear_po_draft`, and `remove_member` automatically switch to the HMAC-sealed two-call fallback (`confirmationToken` + `confirmationText`).
- **Catalog management:** Managers add and update locations (`save_location`), suppliers (`save_supplier`), and products with up to 10 supplier prices (`save_product`). Runtime database grants allow `INSERT` and `UPDATE` only on catalog tables (no `DELETE`), and catalog tools never modify stock levels (opening counts go through `record_stock_movement` with `reason: "adjustment"`).
- **Rate limits & payload caps:** 120 read calls/min and 20 write calls/min per user; max 1 MB request body; max 25 lines per PO draft; PO drafts expire automatically after 24 hours of inactivity.

## Three-Minute Demo Script

1. **0:00–0:35 — Stockroom health at a glance (Manager):**
   - Prompt: *"Give me a stockroom health dashboard with KPIs, stock value by category, low-stock items, and submitted purchase orders."*
   - Show the `inventory-dashboard` widget composed from intent; toggle **Low stock only** right inside the widget.
2. **0:35–1:15 — Weekly reorder review & conversational PO draft (Staff):**
   - Prompt: *"Check our reorder rules and low-stock items, then start a PO draft for Highland Leaf Co. with our Assam Tea and Green Cardamom."*
   - Show `get_reorder_guide` / Skills + `list_stock` (`stock-table` widget) + `add_to_po_draft` over two messages + `view_po_draft` + `submit_po_draft` (`po-card` widget).
3. **1:15–2:00 — Separation of duties & confirmed approval (Manager):**
   - Show that a staff user (or the submitting manager when another manager exists) is refused on `approve_purchase_order`.
   - Second manager runs *"Approve purchase order #..."*, completes the typed PO-number confirmation, and sees the updated `po-card` move to **Approved**.
4. **2:00–2:35 — Safe receiving & negative-stock protection (Staff):**
   - Click **Mark received into stock** on the `po-card` (or run `receive_purchase_order`); repeat the call to prove stock is added **once**, not twice.
   - Try deducting more units than on hand with `record_stock_movement` to show the clean refusal (stock never goes below zero).
5. **2:35–3:00 — Tenant isolation & audit trail (Manager):**
   - Run `list_audit_log` to show every allowed and refused action logged with `requestId` and zero arguments/secrets, and note that a second company on the same Worker sees only its own SKUs, suppliers, POs, and playbook.

## Suggested Monthly Pricing (Assumptions)

### Estimated Infrastructure Cost (Assumptions)
*All figures below are planning assumptions based on published Cloudflare and Neon pricing tiers as of 2026-12 and should be verified against actual client usage.*

| Component | Assumed Plan / Usage (for 20 small-business tenants, ~2,000 tool calls/company/month = 40,000 calls/month) | Assumed Monthly Cost |
| --- | --- | --- |
| Cloudflare Workers Paid + Durable Objects + Hyperdrive + D1 | $5/mo base covers 10M Worker requests, 1M DO requests, 5M D1 reads, Hyperdrive included | ~$5–$8 / mo |
| Neon Postgres (Launch / Scale tier, staging + production branches) | Small transactional inventory workload (< 5 GB storage, modest compute-hours) | ~$19–$25 / mo |
| Domain / DNS / monitoring buffer | Custom domain on Cloudflare + log retention margin | ~$2–$5 / mo |
| **Total fixed + variable infra (20 tenants)** | | **~$26–$38 / mo (~$1.50–$2.00 per tenant/mo)** |

### Suggested Client Price
- **Standard SaaS tier (per company):** **$79 / month** for up to 10 users and 2 warehouse locations (or **$99 / month** including initial catalog onboarding and quarterly playbook tune-ups).
- **Why this price makes sense (assumptions):**
  - Infrastructure cost per tenant is under **$2/month**, leaving **> 95% gross margin** to cover support, security maintenance, and upgrades.
  - Preventing even **one stockout or one duplicate supplier order per quarter** saves a small distributor well over $79/month in expedited freight or dead stock.
  - Because the product runs inside Claude and ChatGPT (which the client already pays for), there is no separate front-end SaaS seat tax or staff retraining overhead.

## Reflection

What I learned: I learned that tracking stock movements makes it easier to explain where a count came from.  
What was hard and how I got past it: The hardest part was making sure two people couldn't take the same stock at once. The database lock and the concurrent test showed that only one request could succeed.  
What I will learn next on my own: I want to watch someone prepare, approve, and receive a purchase order and see where they get stuck.
