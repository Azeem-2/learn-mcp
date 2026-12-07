import { createMcpHandler } from "agents/mcp/server";
import { createExecutionContext, createMessageBatch, getQueueResult, introspectWorkflow, runInDurableObject } from "cloudflare:test";
import { env, tracing } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { copyDemo } from "../scripts/copy-demo";
import { mcpScope, scopes } from "../src/auth";
import { eventsQueueName } from "../src/events";
import type { EventQueueMessage } from "../src/events";
import { importQueueName } from "../src/imports";
import type { ImportMessage } from "../src/imports";
import worker from "../src/index";
import { withSpan } from "../src/observability";
import type { ToolCallLog } from "../src/observability";
import { createServer } from "../src/server";
import { resolveTenant } from "../src/tenant";
import type { Tenant } from "../src/tenant";
import { userStateFor, writeRateLimit } from "../src/user-state";
import { callTool, confirmWith, mcpRequest, modern, rpc, tasksCapabilities } from "./mcp-http";
import type { ToolResult } from "./mcp-http";
import { connect, fetchWorker } from "./oauth";
import type { Person } from "./oauth";
import { envWith, sql, urls } from "./sql";

const allowedLogKeys = ["durationMs", "errorType", "orgId", "requestId", "result", "tool", "userId"];

let ada: Person;
let member: Person;
let readOnlyToken: Person;

function captureToolLogs() {
  const raw: string[] = [];
  const spy = vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
    if (args.length === 1 && typeof args[0] === "string") raw.push(args[0]);
  });
  return {
    spy,
    raw,
    parsed: (): ToolCallLog[] => raw.map((line) => JSON.parse(line) as ToolCallLog),
  };
}

function assertExactLogShape(entry: ToolCallLog) {
  expect(Object.keys(entry).sort()).toEqual(allowedLogKeys);
  expect(typeof entry.tool).toBe("string");
  expect(typeof entry.orgId).toBe("string");
  expect(typeof entry.userId).toBe("string");
  expect(entry.requestId).toMatch(/^[0-9a-f-]{36}$/i);
  expect(typeof entry.durationMs).toBe("number");
  expect(entry.durationMs).toBeGreaterThanOrEqual(0);
  expect(["ok", "refused", "error"]).toContain(entry.result);
  expect(entry.errorType === null || typeof entry.errorType === "string").toBe(true);
}

beforeAll(async () => {
  ada = await connect("Ada");
  const rawMember = await connect("Member");
  await env.AUTH_DB.prepare("INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, 'member', ?)")
    .bind(crypto.randomUUID(), ada.orgId, rawMember.userId, new Date().toISOString()).run();
  member = await connect("Member", { browser: rawMember.browser, orgId: ada.orgId });
  readOnlyToken = await connect("Ada", { browser: ada.browser, orgId: ada.orgId, scope: `openid ${mcpScope} ${scopes.read}` });
  await copyDemo(urls.owner, ada.orgId);
});

beforeEach(async () => {
  vi.restoreAllMocks();
  for (const person of [ada, member]) {
    await runInDurableObject(userStateFor(env, person), async (instance, state) => {
      instance.now = () => Date.now();
      await state.storage.deleteAlarm();
      await state.storage.deleteAll();
    });
  }
  await sql("DELETE FROM audit_log WHERE org_id = $1", [ada.orgId], urls.admin);
});

afterEach(() => vi.restoreAllMocks());

describe("structured tool call logs", () => {
  it("logs every tool call outcome as JSON with only the allowed fields, matching audit_log requestId, and no arguments or secrets", async () => {
    const logs = captureToolLogs();
    vi.spyOn(console, "error").mockImplementation(() => {});

    const privateEmail = "private-invitee-obs@example.com";
    const searchNeedle = "secret-search-needle-42";

    // 1) Success calls (including one carrying personal data in arguments).
    expect((await callTool(ada, "list_catalog", { search: searchNeedle })).isError).not.toBe(true);
    expect((await callTool(ada, "invite_member", { email: privateEmail, role: "member" })).isError).not.toBe(true);

    // 2) Business ToolError.
    expect((await callTool(ada, "get_order", { orderId: 999888 })).isError).toBe(true);

    // 3) Role refusal (member calling admin tool).
    expect((await callTool(member, "list_company_members")).content[0].text).toContain("403 Forbidden");

    // 4) Confirmation refusal (bad fallback token).
    expect((await callTool(ada, "clear_draft", { confirmationToken: "bad-token", confirmationText: "clear" })).isError).toBe(true);

    // 5) Scope refusal (read-only token calling write tool).
    expect((await fetchWorker(mcpRequest(readOnlyToken, "tools/call", {
      name: "create_order",
      arguments: { customerId: 1, items: [{ productId: 1, quantity: 1 }] },
    }))).status).toBe(403);

    // 6) Rate limit refusal.
    const future = Date.now() + 120_000;
    await runInDurableObject(userStateFor(env, ada), (instance) => { instance.now = () => future; });
    for (let i = 0; i < writeRateLimit; i++) {
      expect((await callTool(ada, "add_to_draft", { customerId: 1 })).isError).not.toBe(true);
    }
    expect((await callTool(ada, "add_to_draft", { customerId: 1 })).content[0].text).toContain("Rate limit reached");

    // 7) Database failure (must log only errorType, never the connection string).
    const brokenUrl = "postgres://obs-secret:obs-pass@127.0.0.1:1/broken";
    const adaTenant: Tenant = { ...ada, role: "admin", tier: "shared", database: "HYPERDRIVE" };
    await createMcpHandler(() => createServer(envWith(brokenUrl), adaTenant), { route: "/mcp" })
      .fetch(mcpRequest(ada, "tools/call", { name: "describe_schema", arguments: {} }));

    const entries = logs.parsed();
    expect(entries.length).toBeGreaterThanOrEqual(8);
    for (const entry of entries) assertExactLogShape(entry);

    // Verify specific outcomes and error types.
    expect(entries).toEqual(expect.arrayContaining([
      expect.objectContaining({ tool: "list_catalog", orgId: ada.orgId, userId: ada.userId, result: "ok", errorType: null }),
      expect.objectContaining({ tool: "invite_member", orgId: ada.orgId, userId: ada.userId, result: "ok", errorType: null }),
      expect.objectContaining({ tool: "get_order", orgId: ada.orgId, userId: ada.userId, result: "error", errorType: "ToolError" }),
      expect.objectContaining({ tool: "list_company_members", orgId: ada.orgId, userId: member.userId, result: "refused", errorType: "Forbidden" }),
      expect.objectContaining({ tool: "clear_draft", orgId: ada.orgId, userId: ada.userId, result: "refused", errorType: "ConfirmationRefused" }),
      expect.objectContaining({ tool: "create_order", orgId: ada.orgId, userId: ada.userId, result: "refused", errorType: "InsufficientScope" }),
      expect.objectContaining({ tool: "add_to_draft", orgId: ada.orgId, userId: ada.userId, result: "refused", errorType: "RateLimitExceeded" }),
      expect.objectContaining({ tool: "describe_schema", orgId: ada.orgId, userId: ada.userId, result: "error", errorType: expect.any(String) }),
    ]));

    // Every logged requestId (except the broken-DB call whose audit insert also failed) matches its audit_log row.
    const auditRows = await sql(
      `SELECT actor, tool, result, request_id AS "requestId" FROM audit_log WHERE org_id = $1`,
      [ada.orgId],
    ) as { actor: string; tool: string; result: string; requestId: string }[];
    const auditById = new Map(auditRows.map((row) => [row.requestId, row]));
    for (const entry of entries.filter((e) => e.tool !== "describe_schema")) {
      expect(auditById.get(entry.requestId)).toEqual({
        actor: entry.userId,
        tool: entry.tool,
        result: entry.result,
        requestId: entry.requestId,
      });
    }

    // Never leaks arguments, emails, secrets or connection strings.
    const rawText = logs.raw.join("\n");
    for (const sensitive of [privateEmail, searchNeedle, "999888", "obs-secret", "obs-pass", env.BETTER_AUTH_SECRET, env.REQUEST_STATE_SECRET, ada.token]) {
      expect(rawText).not.toContain(sensitive);
    }
  });
});

describe("custom tracing spans", () => {
  it("opens Cloudflare tracing spans around tools, database transactions, queues and workflows without leaking secrets", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const recorded: { name: string; attributes: Record<string, unknown>; statuses: { code: string; message?: string }[] }[] = [];
    const realEnter = tracing.enterSpan.bind(tracing);
    vi.spyOn(tracing, "enterSpan").mockImplementation(((name: string, cb: (span: Span) => unknown) => {
      const entry = { name, attributes: {} as Record<string, unknown>, statuses: [] as { code: string; message?: string }[] };
      recorded.push(entry);
      return realEnter(name, (span: Span) => {
        const setAttributes = span.setAttributes.bind(span);
        const setAttribute = span.setAttribute.bind(span);
        const setStatus = span.setStatus.bind(span);
        span.setAttributes = ((attrs) => { Object.assign(entry.attributes, attrs); return setAttributes(attrs); }) as Span["setAttributes"];
        span.setAttribute = ((k, v) => { entry.attributes[k] = v; return setAttribute(k, v); }) as Span["setAttribute"];
        span.setStatus = ((status) => { entry.statuses.push(status); return setStatus(status); }) as Span["setStatus"];
        return cb(span);
      });
    }) as typeof tracing.enterSpan);

    // 1) Tool + database transaction spans.
    expect((await callTool(ada, "get_company_settings")).isError).not.toBe(true);
    expect(recorded.some((s) => s.name === "mcp.tool" && s.attributes["mcp.tool"] === "get_company_settings")).toBe(true);
    expect(recorded.some((s) => s.name === "db.transaction" && s.attributes["db.binding"] === "HYPERDRIVE")).toBe(true);

    // 2) Queue send_batch + consume spans (imports) and queue send + consume spans (events).
    const importMsgs: ImportMessage[] = [];
    const ORDER_IMPORTS = {
      send: async (body: ImportMessage) => { importMsgs.push(body); },
      sendBatch: async (items: Iterable<{ body: ImportMessage }>) => { for (const item of items) importMsgs.push(item.body); },
    } as unknown as Queue<ImportMessage>;
    const eventMsgs: EventQueueMessage[] = [];
    const EVENTS = {
      send: async (body: EventQueueMessage) => { eventMsgs.push(body); },
      sendBatch: async (items: Iterable<{ body: EventQueueMessage }>) => { for (const item of items) eventMsgs.push(item.body); },
    } as unknown as Queue<EventQueueMessage>;

    const adaTenant = (await resolveTenant(env, ada))!;
    const started = await confirmWith(async (args) => {
      const res = await createMcpHandler(() => createServer({ ...env, ORDER_IMPORTS, EVENTS }, adaTenant), { route: "/mcp" })
        .fetch(mcpRequest(ada, "tools/call", { name: "bulk_import_orders", arguments: args }));
      return (await res.json<{ result: ToolResult }>()).result;
    }, { csv: "customer_id,product_id,quantity,order_date\n1,1,1,2026-12-01" });
    expect(started.isError).not.toBe(true);

    const importBatch = createMessageBatch(importQueueName, [{ id: "m1", timestamp: new Date(), attempts: 1, body: importMsgs[0] }]);
    const importCtx = createExecutionContext();
    await worker.queue(importBatch, { ...env, EVENTS });
    await getQueueResult(importBatch, importCtx);

    const eventBatch = createMessageBatch(eventsQueueName, [{ id: "e1", timestamp: new Date(), attempts: 1, body: eventMsgs[0] }]);
    const eventCtx = createExecutionContext();
    await worker.queue(eventBatch, { ...env, EVENTS });
    await getQueueResult(eventBatch, eventCtx);

    expect(recorded.some((s) => s.name === "queue.send_batch" && s.attributes["messaging.destination"] === importQueueName)).toBe(true);
    expect(recorded.some((s) => s.name === "queue.consume" && s.attributes["messaging.source"] === importQueueName)).toBe(true);
    expect(recorded.some((s) => s.name === "queue.send" && s.attributes["messaging.destination"] === eventsQueueName)).toBe(true);
    expect(recorded.some((s) => s.name === "queue.consume" && s.attributes["messaging.source"] === eventsQueueName)).toBe(true);

    // 3) Workflow create + terminate spans.
    await using workflow = await introspectWorkflow(env.SALES_REPORTS);
    const created = await rpc(ada, "tools/call", { name: "generate_sales_report", arguments: { year: 2026 } }, modern, 1, tasksCapabilities);
    const taskId = created.result.taskId as string;
    const [instance] = await workflow.get();
    await instance.waitForStepResult({ name: "save-report" });
    await rpc(ada, "tasks/cancel", { taskId }, modern, 2, tasksCapabilities);

    expect(recorded.some((s) => s.name === "workflow.create" && s.attributes["workflow.name"] === "GenerateSalesReport")).toBe(true);
    expect(recorded.some((s) => s.name === "workflow.terminate" && s.attributes["workflow.name"] === "GenerateSalesReport")).toBe(true);

    // 4) Error span records only error.type, never the raw error message.
    await expect(withSpan("test.failure", { "tenant.org_id": ada.orgId }, async () => {
      throw new TypeError("postgres://span-secret:span-pass@127.0.0.1/db");
    })).rejects.toThrow("span-secret");

    const failureSpan = recorded.find((s) => s.name === "test.failure");
    expect(failureSpan?.attributes["error.type"]).toBe("TypeError");
    expect(failureSpan?.statuses).toContainEqual({ code: "error", message: "TypeError" });
    expect(JSON.stringify(recorded)).not.toMatch(/span-secret|span-pass|127\.0\.0\.1/);
  });
});
