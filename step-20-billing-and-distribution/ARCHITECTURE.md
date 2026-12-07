# Architecture Boundaries — Stockroom Sales Assistant (`learn-mcp-step-20`)

> **Rules confirmed for this step on 7 December 2026.** Never change a rule and the code it governs in the same change.

These rules capture the structural boundaries the server follows today. Automated checks in `scripts/check-architecture.sh` enforce the rules a static search can catch, and the Vitest suite enforces the runtime guarantees that static search cannot see.

## Rules

1. **Only `src/database.ts` imports the Postgres driver (`pg`).**
   - **Allowed:** `src/database.ts` (and offline operator script `scripts/migrate.ts`, which lives outside `src/` and `widgets/`).
   - **Why:** Tools, resources, widgets, queues, and workflows must never open raw database connections or skip transaction-scoped tenant isolation.
   - **Checked by:** `scripts/check-architecture.sh` (Rule 1).

2. **Only `src/database.ts` and `src/tenant.ts` open a database connection or transaction, set `app.tenant_id`, or switch SQL roles.**
   - **Allowed:** `withDatabase`, `forTenant`, `BEGIN`, `COMMIT`, `ROLLBACK` (excluding `ROLLBACK TO SAVEPOINT`), `set_config('app.tenant_id', ...)`, and `SET LOCAL ROLE` appear only in `src/database.ts` and `src/tenant.ts`. Non-tenant planner settings (such as `hnsw.iterative_scan` in `src/policies.ts`) stay inside a tenant transaction.
   - **Why:** Guarantees every query runs in a single transaction scoped to one verified company (and switches to `stockroom_cron` only through the tenant helper).
   - **Checked by:** `scripts/check-architecture.sh` (Rule 2) and `test/tenancy/isolation.test.ts`.

3. **Only `src/tenant.ts` accesses Hyperdrive bindings or database connection strings.**
   - **Allowed:** `HYPERDRIVE`, `HYPERDRIVE_ENTERPRISE`, and `.connectionString` appear only in `src/tenant.ts`.
   - **Why:** Keeps shared vs. enterprise database routing in one fail-closed router so tools never know or choose which database they run against.
   - **Checked by:** `scripts/check-architecture.sh` (Rule 3) and `test/tenancy/access.test.ts`.

4. **KV keys and Durable Object names are built only by the tenant helpers in `src/tenant.ts`.**
   - **Allowed:** `tenantKey`, `tenantObjectName`, `tenantCompanyObjectName`, and `tenantUsageObjectName` live in `src/tenant.ts`. `env.CACHE` is accessed only in `src/settings.ts` (via `tenantKey`), `env.USER_STATE` only in `src/user-state.ts` (via `tenantObjectName`), `env.EVENT_SUBSCRIPTIONS` only in `src/subscriptions.ts` (via `tenantCompanyObjectName`), and `env.COMPANY_USAGE` only in `src/billing/usage.ts` (via `tenantUsageObjectName`). Calling `.idFromName(` anywhere else in `src/` or `widgets/` is forbidden.
   - **Why:** Prevents key collisions and cross-tenant object access caused by ad-hoc or user-supplied names.
   - **Checked by:** `scripts/check-architecture.sh` (Rule 4) and `test/tenancy/access.test.ts`.

5. **Secrets from `env` are read only by the module that owns them, and `process.env` is never read in Worker or widget code.**
   - **Allowed:** `BETTER_AUTH_SECRET` is read only in `src/auth.ts`; `REQUEST_STATE_SECRET` is read only in `src/confirm.ts`; `STRIPE_SECRET_KEY` and `STRIPE_WEBHOOK_SECRET` are read only in `src/billing/stripe.ts`. `process.env` is forbidden anywhere in `src/` and `widgets/`.
   - **Why:** Minimizes blast radius and keeps signing and billing keys out of tools, logs, and browser bundles.
   - **Checked by:** `scripts/check-architecture.sh` (Rule 5), `test/security/hardening.test.ts`, and `test/billing.test.ts`.

6. **No tool input schema accepts a company or user identifier.**
   - **Allowed:** Input schemas in `src/tools/*.ts` never declare `orgId`, `org_id`, `userId`, `user_id`, `tenantId`, `tenant_id`, `companyId`, or `company_id`.
   - **Why:** Identity and tenant always come from the verified OAuth token and live D1 membership check, never from caller arguments.
   - **Checked by:** `scripts/check-architecture.sh` (Rule 6), `test/protocol.test.ts`, and `test/tenancy/access.test.ts`.

7. **All tools register inside `src/tools/` under `guardTools` and log through `src/server.ts`.**
   - **Allowed:** `registerTool(` and `registerAppTool(` are called only in `src/tools/*.ts` (wrapped by `guardTools` in `src/server.ts` and re-exported by `src/widgets.ts`). `logToolCall(` is defined in `src/observability.ts` and called only in `src/server.ts`.
   - **Why:** A newly added tool cannot skip scope checks, rate limits, audit rows, or structured JSON tool-call logs.
   - **Checked by:** `scripts/check-architecture.sh` (Rule 7), `test/security/tokens.test.ts`, and `test/observability.test.ts`.

8. **Folder import boundaries stay one-way.**
   - **Allowed:**
     - `widgets/` never imports from `../src`, `pg`, `cloudflare:*`, `better-auth`, or `node:*` (sandboxed browser bundle).
     - `src/tools/` never imports `../index`, `../server`, `cloudflare:*`, or any value from `../database` (`src/tools/shared.ts` may import `type { Query }`).
     - `src/database.ts` never imports `cloudflare:*` (so offline Node scripts in `scripts/` can reuse `forTenant`).
   - **Why:** Keeps browser, tool, server-wiring, and offline-script layers cleanly decoupled.
   - **Checked by:** `scripts/check-architecture.sh` (Rule 8).

9. **Widgets never inject raw HTML or execute dynamic code.**
   - **Allowed:** Zero occurrences of `dangerouslySetInnerHTML`, `innerHTML`, `outerHTML`, `eval(`, or `new Function(` in `widgets/`.
   - **Why:** Outsider-controlled business text (customer names, product names) must always pass through React text escaping and `safeText`.
   - **Checked by:** `scripts/check-architecture.sh` (Rule 9), `test/widgets-ui.test.ts`, and `test/security/hardening.test.ts`.

10. **Strict schemas and strict TypeScript in `src/`.**
    - **Allowed:** Tool schemas in `src/tools/` use `z.strictObject` (never bare `z.object(`), and `src/` contains no `: any` or `as any` type escapes.
    - **Why:** Rejects unexpected fields (such as smuggled `orgId` or `unitPrice`) at the boundary and keeps compiler checks effective.
    - **Checked by:** `scripts/check-architecture.sh` (Rule 10), `npm run typecheck`, and `test/protocol.test.ts`.
