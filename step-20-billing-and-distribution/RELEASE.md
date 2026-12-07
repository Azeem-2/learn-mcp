# Release Checklist — Stockroom Sales Assistant (`learn-mcp-step-20`)

Follow this checklist for every staging and production release. Never run a bare `wrangler deploy`; always target `--env staging` or `--env production` through the npm scripts so `scripts/check-config.ts` validates the configuration first.

## 1. Version and Changelog

- [ ] Bump `version` in `package.json` using Semantic Versioning (patch for fixes, minor for new tools/widgets, major for breaking schema changes). `GET /health` and MCP `serverInfo.version` both read directly from `package.json`.
- [ ] Add a dated entry to [`CHANGELOG.md`](./CHANGELOG.md) summarizing user-visible changes and any schema or config changes.
- [ ] Run all local gates and confirm they pass:
  - `npm run typecheck`
  - `bash scripts/check-architecture.sh`
  - `npm test`
  - `npm run eval:retrieval:test`

## 2. Database Migrations First (Backward-Compatible)

- [ ] Verify every new D1 (`migrations/`) and Neon (`db/migrations/`) migration is **backward-compatible with the currently deployed Worker version** (expand-and-contract: add new tables/columns first; never drop or rename a column the running version still reads in the same release).
- [ ] Apply migrations **before** deploying Worker code:
  - Staging: `npm run migrate:staging`
  - Production: `npm run migrate:production`
- [ ] Confirm `scripts/migrate.ts` applied the migration to both the shared Neon database (`DATABASE_URL`) and every enterprise tenant database (`DATABASE_URL_*`).

## 3. Verify Staging

- [ ] Deploy staging: `npm run deploy:staging`
- [ ] Confirm `GET https://<staging-host>/health` returns `200` with `{ "status": "ok", "version": "<new-version>" }`.
- [ ] Run the live cross-tenant isolation check: `npm run test:staging` (must pass with two users in two distinct companies).
- [ ] Run the automated evals: `npm run evals` (pass rate must stay at or above `evals/baseline.json`).
- [ ] Walk through any affected tools and widgets in [`TESTPLAN.md`](./TESTPLAN.md) across claude.ai, Claude Desktop, and ChatGPT.

### Running the Outbox Sweep by Hand on Staging

Cloudflare's free plan allows at most **five cron triggers per account**, so only `production` configures `triggers.crons` (`0 */6 * * *`) and `staging` has none.

- **Test the `scheduled()` handler locally:** start `npx wrangler dev --test-scheduled` and trigger `curl "http://localhost:8787/__scheduled?cron=0+*/6+*+*+*"` (this runs `sweepUnsentEvents` under `service:events-cron` and writes an audit row when unsent outbox rows exist).
- **Flush unsent outbox rows for a company on deployed staging:** create a small test order for that company — `publishOutboxPositions` immediately enqueues a `publish` message that flushes every unsent `event_outbox` row for that company in position order.
- **Full cross-company sweep on staging (rare):** if you ever need to test a full sweep across all staging companies, temporarily add `"triggers": { "crons": ["0 */6 * * *"] }` to `env.staging` (or run `npx wrangler dev --env staging --test-scheduled` against staging bindings), trigger once, and remove the cron from staging immediately afterward.

## 4. Gradual Rollout to Production (`wrangler versions`)

Use Cloudflare gradual deployments so any regression affects only a small slice of traffic first:

1. Upload the new version without shifting traffic yet (run `node scripts/check-config.ts --env production` first):
   ```bash
   node scripts/check-config.ts --env production
   npx wrangler versions upload --env production
   ```
2. Find the current stable version ID and the newly uploaded version ID:
   ```bash
   npx wrangler versions list --env production
   ```
3. Shift **10%** of traffic to the new version while keeping **90%** on the previous version:
   ```bash
   npx wrangler versions deploy <NEW_VERSION_ID>@10 <OLD_VERSION_ID>@90 --env production --yes
   ```
4. Watch logs, metrics, and traces during the soak window below. If healthy, promote to **50%**, wait, then promote to **100%**:
   ```bash
   npx wrangler versions deploy <NEW_VERSION_ID>@50 <OLD_VERSION_ID>@50 --env production --yes
   npx wrangler versions deploy <NEW_VERSION_ID>@100 --env production --yes
   ```

## 5. What to Watch and for How Long

Keep [`OBSERVABILITY.md`](./OBSERVABILITY.md) open during the rollout:

- **First 15 minutes (at 10% traffic):**
  - `GET /health` returns `200` with the new version.
  - **Workers Logs:** filter by `result != "ok"` — watch for spikes in `result = "error"`, `InsufficientScope`, `Forbidden`, or new `errorType` values.
  - **Workers Metrics:** request error rate (5xx), p95/p99 latency, and CPU time stay within normal baseline.
  - **Workers Traces:** inspect `mcp.tool` -> `db.transaction` spans for Hyperdrive or Neon errors.
- **Next 30 to 60 minutes (after promoting to 100%):**
  - **Cloudflare Queues:** `learn-mcp-step-20-order-imports-dlq` and `learn-mcp-step-20-events-dlq` stay at zero new messages.
  - **Cloudflare Workflows:** `learn-mcp-step-20-sales-reports` instances progress cleanly without stuck or failed steps.
  - **Audit trail (`list_audit_log`):** background actions (`background:*`, `scheduled:sweep_unsent_events`) keep recording `ok`.

## 6. Rollback

If error rates climb, latency spikes, or a client breaks:

```bash
npx wrangler rollback --env production
# Or pin 100% back to a known-good version ID:
npx wrangler versions deploy <OLD_VERSION_ID>@100 --env production --yes
```

Confirm `GET /health` returns the previous version and Workers Logs show errors returning to baseline.

### What a Rollback Cannot Undo

- **Database migrations (Neon Postgres and D1):** rolling back Worker code leaves applied SQL migrations and committed rows in place. Never drop columns or tighten constraints in the same release as code that stops using them; do cleanup in a later release after the new Worker is stable.
- **Durable Object migrations (`migrations` in `wrangler.jsonc`):** `new_sqlite_classes`, renames, and deleted classes are permanent account-level transitions, and SQLite state already written by the new code stays in each Durable Object.
- **External side effects:** already-delivered webhooks, already-shared invitation links, committed orders, and append-only `audit_log` rows cannot be undone by rolling back the Worker.

## 7. Practice Rollback (Run on Staging Before Production)

Rehearse the rollback procedure on staging before your first production release:

1. Record the current staging version and deployment ID:
   ```bash
   curl -s https://<staging-host>/health
   npx wrangler deployments list --env staging
   ```
2. Make a harmless temporary version bump in `package.json` (for example, `1.0.0` -> `1.0.1-rc.1`), upload it, and deploy 100% to staging:
   ```bash
   npx wrangler versions upload --env staging
   npx wrangler versions deploy <NEW_STAGING_VERSION_ID>@100 --env staging --yes
   curl -s https://<staging-host>/health
   ```
   Confirm `/health` reports `1.0.1-rc.1`.
3. Roll staging back to the previous version:
   ```bash
   npx wrangler rollback --env staging
   curl -s https://<staging-host>/health
   ```
   Confirm `/health` immediately reports `1.0.0` again and `npm run test:staging` still passes.
4. Revert the temporary version change in `package.json` before committing.
