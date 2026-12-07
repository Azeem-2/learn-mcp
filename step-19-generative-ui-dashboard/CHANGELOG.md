# Changelog

All notable changes to Stockroom Sales Assistant (`learn-mcp-step-19`) are documented here.
The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow [Semantic Versioning](https://semver.org/).

## [1.1.0] - 2026-12-03

### Added
- Composable widget library under `widgets/lib/` (`KpiCards`, `DataTable`, `Chart`, `Form`, `Report`, and shared `Section` shell) with consistent props and light/dark host theming; refactored `orders-table`, `sales-chart`, `order-form`, and `task-status` onto it.
- Intent-driven `show_dashboard` tool (`src/tools/dashboard.ts`) and interactive `dashboard` widget (`ui://stockroom/dashboard.html`) composing 1 to 4 live sections (`kpis`, `chart`, `table`, `report`) inside one tenant transaction with per-section savepoint isolation, reusing shared query functions in `src/sales.ts`, `src/orders.ts`, and `src/report-runs.ts`.
- Interactive date-range and chart-grouping controls inside the `dashboard` widget that re-call `show_dashboard` through `app.callServerTool` and notify the model via `app.updateModelContext`.
- `INTENTS.md` mapping ten example user intents to tools, skills, dashboard sections, and widgets, plus updated `skills/monthly-sales-review/SKILL.md` and tool descriptions.
- `evals/dashboard.json` (20 dashboard and contrast prompts with `expectedSections` scoring support in `evals/scoring.ts` and `--prompts` support in `evals/run.ts`) and `evals/dashboard-manual-pass.md`.

## [1.0.0] - 2026-12-03

### Added
- Separate `staging` (`learn-mcp-step-19-staging`) and `production` (`learn-mcp-step-19`) Wrangler environments alongside the local default, with isolated D1, KV, Hyperdrive, Queues (+ DLQs), Workflows, Durable Objects, and a commented custom domain route on production.
- Production-only outbox sweep cron trigger (`0 */6 * * *`) to stay within Cloudflare's five-cron free plan limit, with manual staging sweep instructions in `RELEASE.md`.
- Deployment safety scripts: `deploy:staging`, `deploy:production`, `migrate:staging`, `migrate:production`, `check:config`, and a guard preventing bare `npm run deploy` from reaching production by accident.
- `scripts/check-config.ts` to block deploys when placeholder IDs remain, required bindings are missing, or staging and production share any resource.
- `GET /health` endpoint returning `{ status, version }` only, with `cache-control: no-store` and no database, secret, or tenant access.
- `scripts/check-staging-isolation.ts` (`npm run test:staging`) to verify live cross-tenant isolation across two companies for every read-only tool, temporary draft lines, tasks, skills, events, and audit rows.
- `evals/baseline.json` baseline gating in `evals/run.ts` so eval regressions block promotion to production.
- `.github/workflows/step-19.yml` GitHub Actions pipeline: secret-free verification on every push and pull request; on `main` once `STEP_18_DEPLOY` is on, serialized staging deploy, cross-tenant isolation check, baseline-gated evals, and human-approved production deploy.
- `RELEASE.md` (versioning, backward-compatible migrations, gradual rollout with `wrangler versions`, monitoring windows, rollback limits, and practice rollback steps) and `TESTPLAN.md` (cross-client manual checklist for claude.ai, Claude Desktop, and ChatGPT).
