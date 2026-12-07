# Distribution and Directory Submission Pack — Stockroom Sales Assistant (`learn-mcp-step-20`)

This document prepares the Stockroom Sales Assistant MCP server for listing in **Claude's Connectors Directory** and **ChatGPT's Plugin Directory**, and explains when to use a private custom connector instead.

---

## 1. Public Directory Listing vs. Custom Connector

- **Public directory listing** (Claude Connectors Directory / ChatGPT Plugin Directory): best when selling Stockroom as a multi-tenant SaaS product to many small distributors and retailers who discover and install connectors self-serve. Requires OAuth 2.1, published Privacy Policy and Terms of Service URLs, a dedicated reviewer test account, directory screenshots, and passing each platform's review rules.
- **Private custom connector** (direct `/mcp` URL): best when building a bespoke server for a single enterprise client (or an enterprise company on a dedicated Neon database), or while testing before legal review and domain setup are finished. Custom connectors skip public directory review and allow client-specific billing (for example, direct invoicing).

---

## 2. Claude Connectors Directory Checklist

Mapped from `.claude/skills/build-mcp-app/references/directory-checklist.md` and Anthropic's directory review criteria.

| Area | Requirement | Current status in `learn-mcp-step-20` |
| --- | --- | --- |
| **Auth** | OAuth 2.1 (DCR or CIMD) or authless; no static bearer tokens. | **Ready.** Better Auth OAuth 2.1 with PKCE (`S256`), CIMD allowlist (`claude.ai`, `claude.com`, `chatgpt.com`), DCR fallback, per-company consent, and `WWW-Authenticate` challenges (`src/auth.ts`, `src/index.ts`). |
| **Tool annotations** | Every tool sets `annotations.title` (or `title`), `readOnlyHint`, `destructiveHint`, `idempotentHint` (writes), and `openWorldHint` (`true` for external APIs). | **Ready.** All 36 tools declare `title` and `annotations` (`guardTools` fails closed if `readOnlyHint` is missing). `upgrade_plan` sets `openWorldHint: true` (calls Stripe). |
| **Tool names** | `<= 64` characters, snake_case or kebab-case. | **Ready.** Longest tool name is `answer_business_question` (24 chars); all names are lowercase `snake_case`. |
| **Widget layout** | Inline height `<= 500px`, no nested scroll containers, `44pt` minimum touch targets, WCAG-AA contrast in light and dark themes. | **Partially ready.** All six widgets (`dashboard`, `orders-table`, `sales-chart`, `order-form`, `task-status`, `plan-status`) avoid nested scroll boxes and follow host light/dark CSS tokens. Before submitting, verify every interactive button meets `44px` touch targets and measure inline height in both themes in claude.ai and Claude Desktop. |
| **Theming** | `html, body { background: transparent }`, `<meta name="color-scheme" content="light dark">`, adopt host CSS tokens via `useHostStyles` / `applyHostStyleVariables`. | **Ready.** `widgets/styles.css` sets `background: transparent` and host CSS custom properties; `widgets/host.tsx` calls `useHostStyles`. |
| **External links & checkout** | Use `app.openLink` and declare Allowed Link URIs; keep checkout outside widgets and out of chat forms. | **Ready.** No widget embeds checkout or card inputs (`plan-status` is read-only). `upgrade_plan` opens Stripe Checkout (for companies without a live subscription, expiring older open sessions first) or Stripe's Billing Portal (for companies with an `active`, `trialing`, or `past_due` subscription) outside chat via MCP URL-mode elicitation (`inputRequired.elicitUrl`) with a plain HTTPS link fallback. Declare `https://checkout.stripe.com` and `https://billing.stripe.com` in Allowed Link URIs if any widget ever opens external links. |
| **Helper tools** | Widget-only helper tools carry `_meta.ui.visibility: ["app"]` so they stay hidden from the model's tool list. | **Ready (N/A).** All tools are user/model-facing; none are widget-only helpers. |
| **Billing enforcement** | Server checks plan and usage on every tool call; plan changes only via verified Stripe webhooks. | **Ready.** `guardTools` (`src/server.ts`) checks `CompanyUsage` DO before every tool call except `get_my_plan` and `upgrade_plan`; confirmed costly actions (`bulk_import_orders`, multi-year `generate_sales_report`) reserve their confirmed call weight once right before starting work; `POST /stripe/webhook` verifies `Stripe-Signature` on the raw body for the 6 billing events (`checkout.session.completed`, `checkout.session.async_payment_succeeded`, `checkout.session.async_payment_failed`, `customer.subscription.created`, `customer.subscription.updated`, `customer.subscription.deleted`). |
| **Screenshots** | 3–5 PNGs, `>= 1000px` wide, cropped to the app response only (no prompt text in frame). | **Pending.** Capture against production custom domain before submitting (see Section 6). |
| **Legal & support URLs** | Public HTTPS Privacy Policy, Terms of Service, and support contact on the publisher's domain. | **Pending.** Drafts are included below for legal review; host on the custom domain before submitting. |

---

## 3. ChatGPT Plugin Directory Checklist

Mapped from OpenAI's plugin submission guide and **Commerce and Monetization (Section 5.1)**.

| Area | Requirement | Current status in `learn-mcp-step-20` |
| --- | --- | --- |
| **Commerce & monetization (Section 5.1)** | A listed ChatGPT plugin must not display subscription pricing, promote upgrades, or link to checkout inside ChatGPT. | **Ready via `CHATGPT_LISTING=true`.** Setting `CHATGPT_LISTING="true"` on the ChatGPT-listing deployment keeps all monthly usage limits enforced on the server, **omits `upgrade_plan` from tool registration completely**, and removes all pricing, upgrade hints, and Stripe links from `get_my_plan`, the `plan-status` widget, and limit-reached error messages. |
| **Transport & endpoint** | Remote Streamable HTTP `/mcp` over HTTPS with valid TLS on a custom domain. | **Ready in code; custom domain pending.** Uncomment `routes` in `wrangler.jsonc` (`env.production`) once domain DNS is on Cloudflare. |
| **Auth** | OAuth 2.1 with PKCE, discovery metadata (`/.well-known/oauth-protected-resource/mcp`), and clean consent page. | **Ready.** Tested against `2026-07-28` and `2025-11-25` MCP protocol versions. |
| **Tool safety & confirmations** | Clear read/write annotations; human confirmation before destructive or costly actions. | **Ready.** `cancel_order`, `remove_member`, `add_policy_document`, `clear_draft`, `approve_report`, `bulk_import_orders`, and multi-year `generate_sales_report` all require confirmation via elicitation or sealed fallback token. |
| **Privacy Policy & Terms** | Public HTTPS URLs matching the submission metadata. | **Pending legal review and hosting.** |
| **Reviewer test account** | Working non-customer account with realistic demo data and clear test prompts. | **Plan ready (Section 5); provision on staging/production before submitting.** |

> **Deployment tip for two directories:** Deploy one production Worker with `CHATGPT_LISTING="false"` for Claude's Connectors Directory (where URL-mode elicitation to Stripe Checkout is allowed), and a separate production environment/hostname with `CHATGPT_LISTING="true"` for ChatGPT's Plugin Directory so both platforms stay strictly compliant.

---

## 4. Legal Drafts

> **DRAFT — FOR LEGAL REVIEW ONLY.** Both documents below are starting drafts prepared for engineering completeness. A qualified lawyer must review, adapt, and approve them for your jurisdiction and business before publishing or submitting to any directory. Replace every `[PLACEHOLDER]` with real company details.

### 4.1 Privacy Policy (Draft — Not Legal Advice)

- **Effective Date:** `[EFFECTIVE DATE]`
- **Company:** `[COMPANY LEGAL NAME]` ("Stockroom", "we", "us")
- **Registered Address:** `[REGISTERED STREET ADDRESS, CITY, COUNTRY]`
- **Privacy Contact:** `[PRIVACY EMAIL ADDRESS]`
- **Website:** `[COMPANY WEBSITE URL]`

1. **What data this MCP server processes.**
   - **Account & organization data** (stored in Cloudflare D1): user name, email address, hashed password, company name, role (`admin` or `member`), pending invitations, and OAuth consent records.
   - **Company business records** (stored in Neon Postgres, isolated per company by row-level security and optional dedicated enterprise databases): customers, products, categories, orders, order lines, sales policies and their vector embeddings, company settings, company playbooks, bulk import jobs, sales report runs, and event outbox records.
   - **Operational & usage state** (stored in Cloudflare Durable Objects and Workers KV): temporary draft orders (auto-deleted after 24 hours), per-user rate-limit timestamps, monthly tool-call counts per company, webhook subscription endpoints, and cached company settings (60-second TTL).
   - **Audit and observability logs**: append-only `audit_log` rows storing only actor ID, tool name, outcome (`ok`, `refused`, `error`), request ID, and timestamp — never tool arguments, customer names, emails, or secrets. Structured Worker logs follow the same 7-field allowlist.
   - **Billing records**: Stripe Checkout session IDs, Stripe customer IDs, Stripe subscription IDs, and active plan tiers. **Stockroom never receives, processes, or stores credit card numbers or bank details**; all payment details are entered directly on Stripe's hosted Checkout pages.
2. **How data is used.** Data is used solely to answer authenticated MCP tool calls for the company the user selected at OAuth consent, enforce per-company plan limits, deliver user-configured event webhooks, and maintain security audit logs. We do not sell customer data or train AI models on company business records.
3. **Subprocessors.**
   - **Cloudflare, Inc.** (Workers compute, D1 auth database, Durable Objects, Queues, Workflows, KV cache, Workers AI embeddings, Hyperdrive).
   - **Neon, Inc.** (managed PostgreSQL database hosting).
   - **Stripe, Inc.** (hosted checkout and subscription billing; omitted where billing is disabled).
   - **AI Host Clients** (Anthropic / OpenAI): receive tool results only during user-initiated sessions connected by the user.
4. **Retention and deletion.** Draft orders expire after 24 hours; monthly usage counters roll over each UTC month and prune prior months; event outbox records cover a 30-day retention window. Company administrators may request account and tenant data export or deletion by emailing `[PRIVACY EMAIL ADDRESS]`.
5. **Security.** All traffic uses HTTPS/TLS; OAuth 2.1 enforces PKCE and single-use refresh tokens; database access enforces least-privilege roles and forced row-level security; destructive actions require explicit human confirmation.
6. **Your rights.** Depending on `[GOVERNING JURISDICTION]`, users may have rights to access, correct, export, or delete personal data. Contact `[PRIVACY EMAIL ADDRESS]`.

### 4.2 Terms of Service (Draft — Not Legal Advice)

- **Effective Date:** `[EFFECTIVE DATE]`
- **Provider:** `[COMPANY LEGAL NAME]`, `[REGISTERED STREET ADDRESS, CITY, COUNTRY]`
- **Support Contact:** `[SUPPORT EMAIL ADDRESS]`
- **Governing Law:** `[GOVERNING JURISDICTION]`

1. **Service description.** Stockroom provides a remote Model Context Protocol (MCP) server enabling authorized company personnel to query sales analytics, manage orders and drafts, run durable reports, import historical orders, and search company sales policies through compatible AI clients.
2. **Accounts and company authority.** Each OAuth connection is scoped to one company chosen at sign-in. Company administrators are responsible for managing member invitations, removals, and role assignments. Access ends immediately upon removal from the company.
3. **Plans, usage limits, and billing.** Usage is metered per company per UTC calendar month according to the company's active plan (`Free`, `Team`, or `Business`). When a company reaches its monthly limit, tool calls are refused until the next UTC month or until a company administrator upgrades through Stripe Checkout outside the chat (where available). Plan changes take effect only when confirmed by Stripe. Fees are `[REFUND POLICY PLACEHOLDER]`.
4. **Acceptable use.** Users must not attempt to bypass tenant isolation, probe internal networks via webhook URLs, exceed rate limits, upload unlawful content, or share credentials across companies.
5. **AI outputs and human review.** AI clients interpret tool outputs and generate summaries. Company users remain responsible for verifying orders, reports, and destructive confirmations before approving them.
6. **Availability, warranty disclaimer, and liability cap.** The service is provided "as is" to the extent permitted by `[GOVERNING JURISDICTION]`, with aggregate liability capped at `[LIABILITY CAP PLACEHOLDER, e.g., fees paid in the prior 12 months]`.
7. **Termination.** Either party may terminate a subscription at any time; cancellation stops paid-plan background work at its next run-time check and returns the company to the Free plan.

---

## 5. Reviewer Test Account Plan

Prepare a dedicated, isolated review company on the deployed server (never share a customer company or personal account with reviewers):

1. **Company setup:** Create one review company (`Stockroom Demo Distributors`) seeded with `npm run db:copy-demo` and embedded products (`npm run embed`), plus at least one saved policy document (`discounts`) and one published 2026 sales report so `show_dashboard` and `search_sales_policy` return rich results immediately.
2. **Two reviewer accounts (credentials shared only through the private submission form, never in Git):**
   - **Admin reviewer:** `reviewer-admin@[YOUR-DOMAIN]` (role: `admin`) — can test all read, write, admin, confirmation, dashboard, and billing tools.
   - **Member reviewer:** `reviewer-member@[YOUR-DOMAIN]` (role: `member`) — proves non-admins are refused on admin tools (`cancel_order`, `list_company_members`, `upgrade_plan`, `bulk_import_orders`).
3. **Sample review prompts to include in the submission notes:**
   - *"Show a Q2 2026 sales dashboard with KPIs, monthly revenue trend, and top products."* (`show_dashboard` -> `dashboard` widget)
   - *"List our 10 most recent orders."* (`list_orders` -> `orders-table` widget)
   - *"What is our company policy on discounts without approval?"* (`search_sales_policy`)
   - *"Show our current plan and monthly usage."* (`get_my_plan` -> `plan-status` widget)
   - *(Claude listing only, Stripe test mode)* *"Upgrade our company to the Team plan."* (`upgrade_plan` -> URL-mode elicitation to Stripe test Checkout; include Stripe test card `4242 4242 4242 4242` with any future expiry/CVC if testing in test mode).
4. **Post-review hygiene:** Rotate the reviewer passwords and reset/delete the review company data after directory approval.

---

## 6. Screenshots Needed

### Claude Connectors Directory (3–5 PNGs)
Requirements from `.claude/skills/build-mcp-app/references/directory-checklist.md`: `>= 1000px` wide, cropped strictly to the app/widget response (no user prompt text, no private emails, no browser chrome).
1. **`dashboard` widget** (`show_dashboard`): KPI cards, monthly trend chart, and orders table rendered in light or dark theme.
2. **`sales-chart` widget** (`get_sales_summary`): Revenue by product bar chart with clean axis labels and host theming.
3. **`orders-table` widget** (`list_orders`): Paginated order list with Load More control.
4. **`order-form` widget** (`open_order_form`): Customer/product picker form ready to create an order.
5. **`plan-status` widget** (`get_my_plan`): Plan tier, monthly usage bar, and limits (no checkout inside widget).

### ChatGPT Plugin Directory
- 3–5 screenshots matching OpenAI's asset specs (using the `CHATGPT_LISTING=true` deployment so **no pricing, upgrade links, or checkout references appear** in any ChatGPT screenshot).

### Bootcamp Submission Screenshots (in `step-20-billing-and-distribution/`)
- `claude.png`: Showing a monthly usage limit being reached and `get_my_plan` after a Stripe test-mode upgrade in Claude.
- `chatgpt.png`: Showing a monthly usage limit being reached and `get_my_plan` after a test-mode upgrade in ChatGPT.

---

## 7. What Is Still Missing Before You Can Submit

1. **Custom HTTPS domain:** Point a real domain (e.g., `mcp.[YOUR-DOMAIN]`) to Cloudflare, enable `routes` in `wrangler.jsonc`, and set `BETTER_AUTH_URL` to that domain.
2. **Real Cloudflare, Neon, and Stripe IDs/secrets:** Replace all `REPLACE_WITH_*` placeholders in `wrangler.jsonc`, run `scripts/stripe-setup.ts` in test mode (or create live prices only after passing review and updating the test-mode guard intentionally), **switch on Stripe's Customer Billing Portal once in Stripe's test dashboard** (required so companies with a live subscription can change plans or fix payment methods without creating a second subscription), register the `/stripe/webhook` endpoint in Stripe subscribed to the 6 events (`checkout.session.completed`, `checkout.session.async_payment_succeeded`, `checkout.session.async_payment_failed`, `customer.subscription.created`, `customer.subscription.updated`, `customer.subscription.deleted`), and set `STRIPE_SECRET_KEY` and `STRIPE_WEBHOOK_SECRET` via `wrangler secret put`.
3. **Legal review and hosted legal pages:** Have a lawyer review and finalize the Privacy Policy and Terms of Service drafts above, replace all `[PLACEHOLDER]` fields, and publish them at public HTTPS URLs (for example `https://[YOUR-DOMAIN]/privacy` and `https://[YOUR-DOMAIN]/terms`).
4. **Widget visual audit:** Check every widget in both light and dark themes in claude.ai and Claude Desktop for `<= 500px` inline height, `44pt` touch targets, and WCAG-AA contrast.
5. **Provision reviewer accounts & capture screenshots:** Seed the isolated review company, verify every prompt in `TESTPLAN.md`, and capture the 3–5 directory PNGs (`>= 1000px` wide, cropped to response only).
6. **Live staging evals and edge rate-limiting:** Run `npm run evals` and `npm run evals:dashboard` against staging to confirm `>= 90%` pass rate, and configure Cloudflare WAF / IP rate-limiting rules on the production zone before opening to the public.
