# Observability Guide — Stockroom Sales Assistant (`learn-mcp-step-17`)

## What the Server Records

- **Workers Logs and Traces (`wrangler.jsonc`):** `observability.enabled`, `logs` (including `invocation_logs`), and `traces` are on at `head_sampling_rate: 1`, with `redact_query_string: true` so OAuth codes and invitation IDs in URLs are never persisted.
- **Structured tool-call logs (`src/observability.ts`, invoked from `guardTools` in `src/server.ts`):** every tool call — including scope refusals, rate-limit refusals, role refusals, and errors — emits one JSON line with exactly seven fields:
  `{ tool, orgId, userId, requestId, durationMs, result, errorType }`.
  Tool arguments, secrets, SQL, and personal data are never logged. `requestId` is the exact same UUID stored in `audit_log`.
- **Custom tracing spans (`withSpan` in `src/observability.ts` using `tracing.enterSpan` from `cloudflare:workers`):**
  - `mcp.tool` — wraps every tool call in `src/server.ts` (`mcp.tool`, `tenant.org_id`, `request.id`, `mcp.result`, `error.type`).
  - `db.transaction` — wraps every Postgres transaction in `src/tenant.ts` (`db.system`, `db.binding`, `tenant.org_id`, `db.role`).
  - `queue.send` / `queue.send_batch` / `queue.consume` — wraps `ORDER_IMPORTS` and `EVENTS` producer and consumer calls (`messaging.system`, `messaging.destination` or `messaging.source`, `messaging.batch.size`, `tenant.org_id`).
  - `workflow.create` / `workflow.send_event` / `workflow.step` / `workflow.terminate` — wraps `GenerateSalesReport` lifecycle calls and steps (`workflow.name`, `workflow.step` or `workflow.event_type`, `tenant.org_id`).
- **Audit trail (`audit_log` table / `list_audit_log` tool):** append-only per-company record of every tool call and background action, keyed by `requestId`.

## Where to Look When Something Breaks

| Symptom | Where to look first | What to check |
| --- | --- | --- |
| **User gets `401` or cannot connect to `/mcp`** | Cloudflare Workers Logs (`invocation_logs` on `/mcp` and `/api/auth/*`) | Check status code and `WWW-Authenticate` challenge; verify `BETTER_AUTH_URL` matches the deployed URL, the token's `aud`/`iss`/`exp` are valid, and `AUTH_DB` migrations are applied. |
| **Tool call is refused (`403` or error text)** | Workers Logs filtered by `orgId` and `result = "refused"`, plus `list_audit_log` by `requestId` | Check `errorType`: `InsufficientScope` (reconnect with missing scope), `Forbidden` (user is `member`, not `admin`, in D1 `member` table), `ConfirmationRefused` (expired/wrong confirmation word), or `RateLimitExceeded` (wait for the 60s window). |
| **Tool returns `"Try again shortly"` or is slow** | Workers Logs (`result = "error"` or high `durationMs`), then open the trace in **Workers Traces** | Inspect `errorType`, then follow `mcp.tool` -> `db.transaction` span (`db.binding`, `error.type`). Check Cloudflare Hyperdrive and Neon dashboard for connection errors, compute wake-up latency, or missing enterprise binding. |
| **Bulk import stays `running` or fails rows** | `get_import_status` tool, then **Workers Traces** (`queue.send_batch` / `queue.consume`) and **Cloudflare Queues** (`learn-mcp-step-17-order-imports` & `-dlq`) | Row validation errors appear in `get_import_status.failures`. If the whole import is `refused`, check `list_audit_log` for `background:bulk_import` (the starter was removed or demoted mid-run). If messages hit the DLQ, check `db.transaction` error types in consumer traces. |
| **Sales report is stuck, refused, or failed** | `get_report_status` (`status`, `currentStep`, `reason`), **Cloudflare Workflows** (`learn-mcp-step-17-sales-reports`), and **Workers Traces** (`workflow.*`) | `waiting_for_confirmation` needs `confirm_sales_report` (or `tasks/update`); `waiting_for_approval` needs an admin to call `approve_report`. Check `list_audit_log` for `background:sales_report` / `background:publish_report` if refused (removed starter, demoted approver, or timeout). |
| **Webhooks or MCP Events are missing** | `list_recent_events` tool, **Workers Traces** (`queue.send` / `queue.consume` on `learn-mcp-step-17-events` & `-dlq`), and `list_audit_log` | Confirm the outbox row exists in `list_recent_events`. Refresh `events/subscribe` to read `deliveryStatus.lastError` (`timeout`, `http_5xx`, `tls_error`, etc.). Check `scheduled:sweep_unsent_events` and `background:event_delivery` in `list_audit_log` (a `refused` entry means the subscriber left the company). |
| **Widget does not render or fails on button click** | MCP Inspector (`resources/read` on `ui://stockroom/<name>.html`) and **Workers Logs** | Confirm the tool returned `structuredContent` (or the JSON text fallback). Widget actions call normal server tools (`list_orders`, `list_catalog`, `create_order`, `get_report_status`), so any action failure appears in Workers Logs as a standard tool-call JSON line. |
| **Unexpected CPU spikes or error-rate increase** | **Cloudflare Workers Metrics** (requests, error rate, CPU time) -> filter **Workers Logs** by `result != "ok"` | Group tool-call logs by `tool`, `orgId`, and `errorType` to see whether one company or one tool is causing retries, rate limits, or slow queries. |
