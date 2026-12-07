# Security & Threat Model — Stockroom Inventory (`learn-mcp-step-21`)

This server is a multi-tenant remote MCP server for inventory and purchasing. Every company shares one Cloudflare Worker deployment and one Neon Postgres database (per environment), so every layer enforces tenant isolation, least privilege, and human confirmation for sensitive actions.

## Roles and Scopes

| Role (D1 `member.role`) | App Role | What they can do |
| --- | --- | --- |
| `admin`, `owner`, `manager` | `manager` | All stockroom read/write tools plus manager-only tools: `save_location`, `save_supplier`, `save_product`, `list_company_members`, `invite_member`, `remove_member`, `update_company_settings`, `update_playbook`, `approve_purchase_order`, `cancel_purchase_order`, `list_audit_log`. |
| `member` (or any unknown role) | `staff` | Read stock, suppliers, POs, settings, reorder guide; record stock movements; build/view/clear/submit PO drafts; receive approved POs into stock. Refused `403 Forbidden` on all manager tools. |

OAuth access tokens carry least-privilege scopes checked before any tool runs:
- `mcp:tools`: required to call `/mcp`.
- `inventory:read`: read-only tools and private company skills (`skills/list`, `company-playbook`).
- `inventory:write`: non-manager write tools (`record_stock_movement`, `add_to_po_draft`, `clear_po_draft`, `submit_po_draft`, `receive_purchase_order`).
- `company:admin`: manager tools (always paired with the live D1 `role === "manager"` check — a token carrying `company:admin` for a staff user is still refused with `403 Forbidden`).

## Threat Model and Defences

| Threat | Mitigation | Test Coverage |
| --- | --- | --- |
| **Forged, expired, or wrong-audience tokens** | `requireMcpAuth` validates signature, `iss`, `aud` (exact `/mcp` resource URL), `exp`, `azp`, and `mcp:tools`. No raw bearer token is ever forwarded into tool handlers. | `test/auth.test.ts`, `test/security/tokens.test.ts` |
| **Stale role or removed user** | `resolveTenant` re-reads D1 `member` on every `/mcp` call; removed users get HTTP `403` immediately and refresh tokens fail. Demoted managers lose manager rights on their next call. | `test/auth.test.ts`, `test/tenancy/access.test.ts` |
| **Cross-tenant data leakage** | Every table has `org_id` with `ENABLE` + `FORCE ROW LEVEL SECURITY`, `stockroom_app` has `NOBYPASSRLS` and owns no tables, `TRUNCATE` is revoked, every query filters `WHERE org_id = $1`, and `UserState` DOs are keyed strictly by `org:<orgId>:user:<userId>`. No tool accepts an `orgId` or `userId` input. | `test/tenancy/isolation.test.ts`, `test/tenancy/access.test.ts`, `test/skills.test.ts` |
| **Self-approval of purchase orders** | `approve_purchase_order` checks D1 manager count: a manager cannot approve a PO they submitted unless they are the company's only manager. | `test/purchase-orders.test.ts` |
| **Unconfirmed destructive or approval actions** | `approve_purchase_order`, `cancel_purchase_order`, `clear_po_draft`, and `remove_member` require form elicitation (or sealed two-call fallback). `approve_purchase_order` and `cancel_purchase_order` refuse missing or wrong-status POs before asking for confirmation and re-check inside the `FOR UPDATE` transaction. `requestState` is HMAC-signed with `REQUEST_STATE_SECRET`, bound to company, user, tool, canonical arguments, mode, and 5-minute TTL, and spent once in `UserState` before the action runs. | `test/security/confirmations.test.ts`, `test/purchase-orders.test.ts` |
| **Catalog deletion or raw user ID exposure** | `stockroom_app` has `SELECT, INSERT, UPDATE` only (no `DELETE`) on `locations`, `products`, `suppliers`, and `supplier_prices`; stock still changes only via append-only `stock_movements`. Purchase orders and stock movements resolve raw user IDs through D1 for the caller's company's current members only (`"Former member"` for anyone else). | `test/inventory.test.ts`, `test/purchase-orders.test.ts`, `test/security/hardening.test.ts` |
| **Negative stock from concurrent deductions** | `stock_movements` is append-only; a `BEFORE INSERT` trigger (`SECURITY INVOKER`) acquires `pg_advisory_xact_lock(hashtext(org_id), product_id)` and rejects any movement that would take location stock below zero (`SQLSTATE 23514`). | `test/inventory.test.ts` |
| **Double-receiving or duplicate PO submission** | `submit_po_draft` locks the draft in `UserState` and uses a unique `(org_id, draft_id)` index on `purchase_orders`. `receive_purchase_order` locks the PO row `FOR UPDATE`, transitions `approved -> received` once, and enforces a unique partial index on `stock_movements` for `(org_id, reference_type, reference_id, product_id)`. | `test/purchase-orders.test.ts`, `test/user-state.test.ts` |
| **Prompt injection in supplier, product, PO notes, or playbook** | Tool outputs wrap outsider-controlled fields with `untrustedDataNotice` and `quoteUntrusted`. Company playbook entries collapse line breaks into `> ` blockquote lines with a data-not-instructions warning. Widgets strip control/bidi characters via `safeText` and render through React escaping with zero raw HTML injection. | `test/security/hardening.test.ts`, `test/skills.test.ts`, `test/widgets-ui.test.ts` |
| **Abuse, DoS, or oversized payloads** | Request bodies over 1 MB are rejected with HTTP `413` before JSON parsing (declared or streamed). Per-user Durable Object rate limits enforce 120 read calls/min and 20 write calls/min and fail closed if the DO is unreachable. | `test/security/hardening.test.ts`, `test/user-state.test.ts` |
| **Secret leakage in logs or errors** | `attempt()` catches unexpected errors and logs only `errorType`; `logToolCall()` emits only the 7 fixed metadata fields (never arguments, notes, emails, tokens, or connection strings). `audit_log` is append-only (`SELECT, INSERT` only for `stockroom_app`). | `test/security/hardening.test.ts`, `test/observability.test.ts` |
| **SSRF via OAuth Client Metadata (CIMD)** | `client-metadata.ts` allows only `https://` metadata URLs on `claude.ai`, `claude.com`, and `chatgpt.com` with no redirects (`3xx` refused except `304`). | `test/auth.test.ts` |
