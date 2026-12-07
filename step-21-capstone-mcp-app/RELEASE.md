# Release & Rollback Checklist — Stockroom Inventory (`learn-mcp-step-21`)

Stockroom Inventory deploys to two isolated Cloudflare environments (`staging` and `production`), each backed by its own D1 sign-in database, its own fresh Neon branch/database, and one Hyperdrive config (with query caching turned **off**).

Bare `npm run deploy` is intentionally refused. Always deploy to `--env staging` first, verify it, and then promote to `--env production`.

## Environment Setup (First Time)

1. **Neon (fresh database or branch per environment):**
   - Create a staging branch and a production branch (or database) for Stockroom Inventory.
   - Apply migrations (`0001_schema.sql`, `0002_row_level_security.sql`, `0003_seed_data.sql`) with `npm run db:migrate` using the owner `DATABASE_URL`.
   - Set a password on `stockroom_app` manually in Neon SQL Editor: `ALTER ROLE stockroom_app WITH PASSWORD '...';`.
2. **Cloudflare Hyperdrive (one per environment):**
   - Create one Hyperdrive config for staging and one for production pointing at `stockroom_app`, with **caching disabled** (`--caching-disabled`).
   - Put the staging and production Hyperdrive IDs in `wrangler.jsonc`.
3. **Cloudflare D1 (sign-in data only):**
   - Create `learn-mcp-step-21-staging-auth` and `learn-mcp-step-21-production-auth`, and put their IDs in `wrangler.jsonc`.
4. **Worker Secrets (set separately per environment):**
   - `wrangler secret put BETTER_AUTH_SECRET --env staging` (and `--env production`)
   - `wrangler secret put REQUEST_STATE_SECRET --env staging` (and `--env production`)
5. **Verify configuration:**
   - Run `npm run check:config` — must fail if any placeholder remains or if staging and production share any Worker name, URL, D1 ID, or Hyperdrive ID.

## Pre-Release Checklist

- [ ] `npm run typecheck` passes cleanly.
- [ ] `bash scripts/check-architecture.sh` passes Rules 1–10.
- [ ] `npm test` passes with zero skipped or weakened tests.
- [ ] `npm run migrate:staging` succeeds (D1 + Neon).
- [ ] `npm run deploy:staging` succeeds and `GET /health` returns `{ "status": "ok", "version": "..." }`.
- [ ] `npm run test:staging` passes cross-tenant isolation across two staging companies.
- [ ] `npm run evals` passes at or above `evals/baseline.json` (90%+).
- [ ] Manual pass in `TESTPLAN.md` completed on `claude.ai`, `Claude Desktop`, and `ChatGPT`.
- [ ] `npm run migrate:production` and `npm run deploy:production` approved and completed.
- [ ] Production `GET /health` verified after deploy.

## Rollback

1. **Worker code rollback:** Run `npx wrangler rollback --env production` to revert immediately to the previous Worker version.
2. **Database migrations:** Keep migrations additive (`CREATE TABLE`, `ADD COLUMN`) so an earlier Worker version keeps working if rolled back. Never drop or rename columns in the same release that still reads them.
3. **Emergency access cut-off:** Rotate `BETTER_AUTH_SECRET` or `REQUEST_STATE_SECRET` with `wrangler secret put --env production` if a signing secret is ever suspected compromised.
