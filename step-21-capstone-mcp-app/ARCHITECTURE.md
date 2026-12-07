# Architecture Boundaries — Stockroom Inventory (`learn-mcp-step-21`)

> **Rules confirmed for this step on 7 December 2026.** Never change a rule and the code it governs in the same change.

These rules capture the structural boundaries Stockroom Inventory follows. Automated checks in `scripts/check-architecture.sh` enforce the rules static search can catch, and the Vitest suite enforces the runtime guarantees static search cannot see.

## Rules

1. **Only `src/database.ts` imports the Postgres driver (`pg`).**
   - **Allowed:** `src/database.ts` (and offline operator script `scripts/migrate.ts`, which lives outside `src/` and `widgets/`).
   - **Why:** Tools, skills, and widgets must never open raw database connections or skip transaction-scoped tenant isolation.
   - **Checked by:** `scripts/check-architecture.sh` (Rule 1).

2. **Only `src/database.ts` and `src/tenant.ts` open a database connection or transaction or set `app.tenant_id`.**
   - **Allowed:** `withDatabase`, `forTenant`, `BEGIN`, `COMMIT`, `ROLLBACK` (excluding `ROLLBACK TO SAVEPOINT`), and `set_config('app.tenant_id', ...)` appear only in `src/database.ts` and `src/tenant.ts`.
   - **Why:** Guarantees every query runs in one transaction scoped to one verified company.
   - **Checked by:** `scripts/check-architecture.sh` (Rule 2) and `test/tenancy/isolation.test.ts`.

3. **Only `src/tenant.ts` accesses `HYPERDRIVE` or `.connectionString`.**
   - **Allowed:** `HYPERDRIVE` and `.connectionString` appear only in `src/tenant.ts`.
   - **Why:** Keeps database access in one fail-closed tenant helper; tools never see connection strings.
   - **Checked by:** `scripts/check-architecture.sh` (Rule 3) and `test/tenancy/access.test.ts`.

4. **Durable Object names are built only through `src/tenant.ts` and `src/user-state.ts`.**
   - **Allowed:** `tenantObjectName` lives in `src/tenant.ts`; `env.USER_STATE` and `.idFromName(` appear only in `src/user-state.ts`.
   - **Why:** Prevents key collisions and cross-tenant Durable Object access from ad-hoc or user-supplied names.
   - **Checked by:** `scripts/check-architecture.sh` (Rule 4) and `test/tenancy/access.test.ts`.

5. **Secrets from `env` stay in their owning module, and `process.env` is never read in Worker or widget code.**
   - **Allowed:** `BETTER_AUTH_SECRET` is read only in `src/auth.ts`; `REQUEST_STATE_SECRET` is read only in `src/confirm.ts`. `process.env` is forbidden anywhere in `src/` and `widgets/`.
   - **Why:** Minimizes blast radius and keeps signing keys out of tools, logs, and browser bundles.
   - **Checked by:** `scripts/check-architecture.sh` (Rule 5) and `test/security/hardening.test.ts`.

6. **No tool input schema accepts a company or user identifier.**
   - **Allowed:** Input schemas in `src/tools/*.ts` never declare `orgId`, `org_id`, `userId`, `user_id`, `tenantId`, `tenant_id`, `companyId`, or `company_id`.
   - **Why:** Identity and tenant always come from the verified OAuth token and live D1 membership lookup, never from caller arguments.
   - **Checked by:** `scripts/check-architecture.sh` (Rule 6), `test/protocol.test.ts`, and `test/tenancy/access.test.ts`.

7. **All tools register inside `src/tools/` under `guardTools` and log through `src/server.ts`.**
   - **Allowed:** `registerTool(` and `registerAppTool(` are called only in `src/tools/*.ts` (wrapped by `guardTools` in `src/server.ts` and re-exported by `src/widgets.ts`). `logToolCall(` is defined in `src/observability.ts` and called only in `src/server.ts`.
   - **Why:** A newly added tool cannot skip scope checks, per-user rate limits, audit rows, or structured tool-call logs.
   - **Checked by:** `scripts/check-architecture.sh` (Rule 7), `test/security/tokens.test.ts`, and `test/observability.test.ts`.

8. **Folder import boundaries stay one-way.**
   - **Allowed:**
     - `widgets/` never imports from `../src`, `pg`, `cloudflare:*`, `better-auth`, or `node:*`.
     - `src/tools/` never imports `../index`, `../server`, `cloudflare:*`, or any value from `../database` (`src/tools/shared.ts` may import `type { Query }`).
     - `src/database.ts` never imports `cloudflare:*` (so offline scripts in `scripts/` can reuse `withDatabase`).
   - **Why:** Keeps browser, tool, server-wiring, and offline-script layers cleanly decoupled.
   - **Checked by:** `scripts/check-architecture.sh` (Rule 8).

9. **Widgets never inject raw HTML or execute dynamic code.**
   - **Allowed:** Zero occurrences of `dangerouslySetInnerHTML`, `innerHTML`, `outerHTML`, `eval(`, or `new Function(` in `widgets/`.
   - **Why:** Outsider-controlled text (product names, supplier names, PO notes) must always pass through `safeText` and React text escaping.
   - **Checked by:** `scripts/check-architecture.sh` (Rule 9), `test/widgets-ui.test.ts`, and `test/security/hardening.test.ts`.

10. **Strict schemas and strict TypeScript in `src/`.**
    - **Allowed:** Tool schemas in `src/tools/` use `z.strictObject` (never bare `z.object(`), and `src/` contains no `: any` or `as any` type escapes.
    - **Why:** Rejects unexpected fields (such as smuggled `orgId` or `unitCost`) at the boundary and keeps compiler checks effective.
    - **Checked by:** `scripts/check-architecture.sh` (Rule 10), `npm run typecheck`, and `test/protocol.test.ts`.
