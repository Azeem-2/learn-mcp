# Observability — Stockroom Inventory (`learn-mcp-step-21`)

This server uses Cloudflare Workers Logs, Cloudflare Workers Traces (OpenTelemetry spans), an append-only Postgres `audit_log`, and an unauthenticated `/health` endpoint. It never uses the deprecated MCP Logging protocol feature.

## Structured Logs (`src/observability.ts`)

Every MCP tool invocation emits exactly one JSON log line via `logToolCall` from `src/server.ts`:

```json
{
  "tool": "list_stock",
  "orgId": "org_...",
  "userId": "usr_...",
  "requestId": "uuid",
  "durationMs": 18,
  "result": "ok",
  "errorType": null
}
```

- **Allowed fields only:** `tool`, `orgId`, `userId`, `requestId`, `durationMs`, `result` (`ok | refused | error`), and `errorType`.
- **Never logged:** tool arguments, SKUs, supplier names, emails, PO notes, bearer tokens, signing secrets, or Postgres connection strings.
- Query strings are redacted at the Workers platform level (`observability.redact_query_string: true` in `wrangler.jsonc`).

## Custom Tracing Spans (`withSpan`)

- `mcp.tool`: wraps every tool execution with attributes `mcp.tool`, `tenant.org_id`, `request.id`, `mcp.result`, and (on failure) `error.type`.
- `db.transaction`: wraps every `inTenantDatabase` Postgres transaction with `db.system`, `db.binding` (`HYPERDRIVE`), `tenant.org_id`, and `db.role` (`stockroom_app`).
- On error, spans record only `error.type` (never raw SQL or error messages).

## Append-Only Audit Trail (`audit_log`)

Every tool call (and scope-refused skill/resource read) writes one row into `audit_log` with the same `request_id` as the structured log line so operators can correlate Workers Logs with the database trail.
- `stockroom_app` has `SELECT, INSERT` only on `audit_log` (`UPDATE`, `DELETE`, and `TRUNCATE` are denied).
- Managers inspect their company's audit log with `list_audit_log` (filtered by `tool`, `result`, and keyset `cursor`).

## Health Endpoint (`GET /health`, `HEAD /health`)

- Returns `200 OK` with `Cache-Control: no-store` and `{ "status": "ok", "version": "<package.json version>" }`.
- Touches no database, Durable Object, secret, or tenant state. Non-`GET`/`HEAD` requests return `405 Method Not Allowed`.
