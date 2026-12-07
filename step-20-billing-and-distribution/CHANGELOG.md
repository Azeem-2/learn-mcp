# Changelog

All notable changes to Stockroom Sales Assistant (`learn-mcp-step-20`) are documented here.
The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow [Semantic Versioning](https://semver.org/).

## [1.2.0] - 2026-12-03

### Added
- Billing database migration (`db/migrations/0016_billing.sql`): `plans` (`Free` 500/mo, `Team` $29/mo 5,000/mo, `Business` $99/mo 25,000/mo), `company_plans`, `checkout_sessions`, and append-only `stripe_events` with forced row-level security, plus one narrow `SECURITY DEFINER` function (`public.lookup_billing_company`, fixed `search_path`, `EXECUTE` only for `stockroom_app`) for unauthenticated webhook lookups.
- Zero-dependency Stripe HTTP + Web Crypto billing layer (`src/billing/stripe.ts`, `src/billing/webhook.ts`, `src/billing/plans.ts`): test-mode-only key guard (`sk_test_`/`rk_test_`), raw-body `POST /stripe/webhook` with constant-time HMAC-SHA256 verification and 5-minute tolerance, server-side Checkout session recording, single-transaction event deduplication, and out-of-order event protection (`last_event_created`).
- Per-company monthly usage Durable Object (`CompanyUsage` in `src/billing/usage.ts`, named via `tenantUsageObjectName` as `org:<orgId>`), checked fail-closed inside `guardTools` (`src/server.ts`) before every tool call except `get_my_plan` and `upgrade_plan`.
- `get_my_plan` tool with read-only `plan-status` MCP Apps widget (`widgets/plan-status.tsx`, no checkout inside it), `upgrade_plan` tool using URL-mode elicitation (`withUrlElicitation` in `src/confirm.ts`) with plain Checkout link fallback, and `CHATGPT_LISTING=true` mode that keeps limits while dropping upgrade links and plan promotion.
- Monthly-limit-share confirmation prompts on multi-year `generate_sales_report` runs and `bulk_import_orders`, plus run-time plan re-checks in `src/imports.ts` and `src/report-workflow.ts` so mid-run subscription cancellations stop queued background work.
- Operator script `scripts/stripe-setup.ts`, directory submission pack (`DISTRIBUTION.md`), unit-economics assumptions (`PRICING.md`), and comprehensive mocked Stripe billing test suite (`test/billing.test.ts`).

### Fixed
- Prevented duplicate subscriptions per company: `upgrade_plan` now opens Stripe's Customer Billing Portal (`POST /v1/billing_portal/sessions`, using `flow_data` `subscription_update` when `active`/`trialing`, plain portal when `past_due`, returning to `/billing/return`) whenever a live subscription already exists (requires switching on the Billing Portal once in Stripe's test dashboard). When no live subscription exists, `upgrade_plan` expires older open Checkout sessions (`POST /v1/checkout/sessions/{id}/expire`) first and refuses with a clear message if Stripe reports one is already complete.
- Hardened `POST /stripe/webhook` against cross-subscription collisions, unpaid checkouts, newer Stripe payloads, and concurrent first-event races:
  - Events to select in Stripe: `checkout.session.completed`, `checkout.session.async_payment_succeeded`, `checkout.session.async_payment_failed`, `customer.subscription.created`, `customer.subscription.updated`, and `customer.subscription.deleted` (removed `invoice.payment_failed`, which is now ignored).
  - Subscription events for a different subscription ID while a live subscription is stored now change nothing (`outcome: "other_subscription"`); a Checkout completing while another subscription is live keeps the stored subscription, returns `outcome: "duplicate_subscription"`, and writes an `audit_log` row with `result: "error"`.
  - `checkout.session.completed` grants the paid plan only when `payment_status` is `"paid"` or `"no_payment_required"`, otherwise storing customer and subscription IDs as `past_due` until `checkout.session.async_payment_succeeded` or a subscription event grants it (`checkout.session.async_payment_failed` returns the company to Free).
  - Reads `current_period_end` from `items.data[0]` first with subscription-root fallback, handles `customer.subscription.created` like `updated`, and enforces `last_event_created` and live-subscription guards atomically inside the `INSERT ... ON CONFLICT DO UPDATE ... WHERE` upsert (`upsertCompanyPlan`).
- Counted confirmed heavy work accurately from one shared `workUsageCharge` helper: `bulk_import_orders` and multi-year `generate_sales_report` now reserve their confirmed call weight once right before starting work (after the call's initial 1-call count) and refuse without starting anything when remaining monthly calls are insufficient.
- Enforced strict ChatGPT listing compliance when `CHATGPT_LISTING="true"`: `upgrade_plan` is no longer registered at all, `plan-status` widget drops hardcoded upgrade/Stripe copy, and no tool, widget, or error text contains prices, upgrade hints, or Stripe links.

## [1.1.0] - 2026-12-03

### Added
- Composable widget library under `widgets/lib/` (`KpiCards`, `DataTable`, `Chart`, `Form`, `Report`, and shared `Section` shell) with consistent props and light/dark host theming; refactored `orders-table`, `sales-chart`, `order-form`, and `task-status` onto it.
- Intent-driven `show_dashboard` tool (`src/tools/dashboard.ts`) and interactive `dashboard` widget (`ui://stockroom/dashboard.html`) composing 1 to 4 live sections (`kpis`, `chart`, `table`, `report`) inside one tenant transaction with per-section savepoint isolation, reusing shared query functions in `src/sales.ts`, `src/orders.ts`, and `src/report-runs.ts`.
- Interactive date-range and chart-grouping controls inside the `dashboard` widget that re-call `show_dashboard` through `app.callServerTool` and notify the model via `app.updateModelContext`.
- `INTENTS.md` mapping ten example user intents to tools, skills, dashboard sections, and widgets, plus updated `skills/monthly-sales-review/SKILL.md` and tool descriptions.
- `evals/dashboard.json` (20 dashboard and contrast prompts with `expectedSections` scoring support in `evals/scoring.ts` and `--prompts` support in `evals/run.ts`) and `evals/dashboard-manual-pass.md`.

## [1.0.0] - 2026-12-03

### Added
- Separate `staging` (`learn-mcp-step-20-staging`) and `production` (`learn-mcp-step-20`) Wrangler environments alongside the local default, with isolated D1, KV, Hyperdrive, Queues (+ DLQs), Workflows, Durable Objects, and a commented custom domain route on production.
- Production-only outbox sweep cron trigger (`0 */6 * * *`) to stay within Cloudflare's five-cron free plan limit, with manual staging sweep instructions in `RELEASE.md`.
- Deployment safety scripts: `deploy:staging`, `deploy:production`, `migrate:staging`, `migrate:production`, `check:config`, and a guard preventing bare `npm run deploy` from reaching production by accident.
- `scripts/check-config.ts` to block deploys when placeholder IDs remain, required bindings are missing, or staging and production share any resource.
- `GET /health` endpoint returning `{ status, version }` only, with `cache-control: no-store` and no database, secret, or tenant access.
- `scripts/check-staging-isolation.ts` (`npm run test:staging`) to verify live cross-tenant isolation across two companies for every read-only tool, temporary draft lines, tasks, skills, events, and audit rows.
- `evals/baseline.json` baseline gating in `evals/run.ts` so eval regressions block promotion to production.
- `.github/workflows/step-20.yml` GitHub Actions pipeline: secret-free verification on every push and pull request; on `main` once `STEP_18_DEPLOY` is on, serialized staging deploy, cross-tenant isolation check, baseline-gated evals, and human-approved production deploy.
- `RELEASE.md` (versioning, backward-compatible migrations, gradual rollout with `wrangler versions`, monitoring windows, rollback limits, and practice rollback steps) and `TESTPLAN.md` (cross-client manual checklist for claude.ai, Claude Desktop, and ChatGPT).
