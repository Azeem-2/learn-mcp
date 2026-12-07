# Changelog

All notable changes to Stockroom Sales Assistant (`learn-mcp-step-18`) are documented here.
The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow [Semantic Versioning](https://semver.org/).

## [1.0.0] - 2026-12-03

### Added
- Separate `staging` (`learn-mcp-step-18-staging`) and `production` (`learn-mcp-step-18`) Wrangler environments alongside the local default, with isolated D1, KV, Hyperdrive, Queues (+ DLQs), Workflows, Durable Objects, and a commented custom domain route on production.
- Production-only outbox sweep cron trigger (`0 */6 * * *`) to stay within Cloudflare's five-cron free plan limit, with manual staging sweep instructions in `RELEASE.md`.
- Deployment safety scripts: `deploy:staging`, `deploy:production`, `migrate:staging`, `migrate:production`, `check:config`, and a guard preventing bare `npm run deploy` from reaching production by accident.
- `scripts/check-config.ts` to block deploys when placeholder IDs remain, required bindings are missing, or staging and production share any resource.
- `GET /health` endpoint returning `{ status, version }` only, with `cache-control: no-store` and no database, secret, or tenant access.
- `scripts/check-staging-isolation.ts` (`npm run test:staging`) to verify live cross-tenant isolation across two companies for every read-only tool, temporary draft lines, tasks, skills, events, and audit rows.
- `evals/baseline.json` baseline gating in `evals/run.ts` so eval regressions block promotion to production.
- `.github/workflows/step-18.yml` GitHub Actions pipeline: secret-free verification on every push and pull request; on `main` once `STEP_18_DEPLOY` is on, serialized staging deploy, cross-tenant isolation check, baseline-gated evals, and human-approved production deploy.
- `RELEASE.md` (versioning, backward-compatible migrations, gradual rollout with `wrangler versions`, monitoring windows, rollback limits, and practice rollback steps) and `TESTPLAN.md` (cross-client manual checklist for claude.ai, Claude Desktop, and ChatGPT).
