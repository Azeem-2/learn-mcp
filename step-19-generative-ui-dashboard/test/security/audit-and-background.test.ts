import { createMcpHandler } from "agents/mcp/server";
import { createExecutionContext, createMessageBatch, getQueueResult, introspectWorkflow, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { copyDemo } from "../../scripts/copy-demo";
import { setTier } from "../../scripts/set-tier";
import { mcpScope, scopes } from "../../src/auth";
import { forTenant } from "../../src/database";
import { serviceCronIdentity } from "../../src/delivery";
import { eventsQueueName } from "../../src/events";
import type { EventQueueMessage } from "../../src/events";
import { importQueueName } from "../../src/imports";
import type { ImportMessage } from "../../src/imports";
import worker from "../../src/index";
import { createServer } from "../../src/server";
import { eventSubscriptionsFor } from "../../src/subscriptions";
import { resolveTenant } from "../../src/tenant";
import type { Tenant } from "../../src/tenant";
import { userStateFor, writeRateLimit } from "../../src/user-state";
import { callConfirmedTool, callTool, confirmWith, mcpRequest, modern, readRpc, rpc, tasksCapabilities } from "../mcp-http";
import type { ToolResult } from "../mcp-http";
import { connect, fetchWorker } from "../oauth";
import type { Person } from "../oauth";
import { enterpriseUrls, sql, urls } from "../sql";

let ada: Person; // Shared-tier admin.
let ben: Person; // Another shared-tier admin.
let eve: Person; // Enterprise-tier admin.
let member: Person; // Plain member in Ada's company.
let readOnlyToken: Person;
let bareToolsToken: Person;

const join = (orgId: string, userId: string, role: string) => env.AUTH_DB
  .prepare("INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)")
  .bind(crypto.randomUUID(), orgId, userId, role, new Date().toISOString()).run();
const leave = (orgId: string, userId: string) => env.AUTH_DB
  .prepare("DELETE FROM member WHERE organizationId = ? AND userId = ?")
  .bind(orgId, userId).run();
const setRole = (orgId: string, userId: string, role: string) => env.AUTH_DB
  .prepare("UPDATE member SET role = ? WHERE organizationId = ? AND userId = ?")
  .bind(role, orgId, userId).run();

async function resetUserState(...people: Person[]) {
  for (const person of people) {
    await runInDurableObject(userStateFor(env, person), async (instance, state) => {
      instance.now = () => Date.now();
      await state.storage.deleteAlarm();
      await state.storage.deleteAll();
    });
  }
}

async function deliverQueue(queueName: string, messages: unknown[], targetEnv: Env = env) {
  const batch = createMessageBatch(queueName, messages.map((body, index) => ({
    id: `msg-${index + 1}`,
    timestamp: new Date(),
    attempts: 1,
    body,
  })));
  const ctx = createExecutionContext();
  await worker.queue(batch, targetEnv);
  return getQueueResult(batch, ctx);
}

beforeAll(async () => {
  [ada, ben, eve] = [await connect("Ada"), await connect("Ben"), await connect("Eve")];
  const rawMember = await connect("Member");
  await join(ada.orgId, rawMember.userId, "member");
  member = await connect("Member", { browser: rawMember.browser, orgId: ada.orgId });
  readOnlyToken = await connect("Ada", { browser: ada.browser, orgId: ada.orgId, scope: `openid ${mcpScope} ${scopes.read}` });
  bareToolsToken = await connect("Ada", { browser: ada.browser, orgId: ada.orgId, scope: `openid ${mcpScope}` });

  await setTier(urls.owner, eve.orgId, "HYPERDRIVE_ENTERPRISE");
  await copyDemo(urls.owner, ada.orgId);
  await copyDemo(urls.owner, ben.orgId);
  await copyDemo(enterpriseUrls.owner, eve.orgId);
});

beforeEach(async () => {
  vi.restoreAllMocks();
  await resetUserState(ada, ben, eve, member);
  await sql("DELETE FROM audit_log", [], urls.admin);
  await sql("DELETE FROM audit_log", [], enterpriseUrls.admin);
});

afterEach(() => vi.restoreAllMocks());

describe("audit log for tools", () => {
  it("writes audit rows for tool success, refused scope, refused role, refused rate limit and error, without arguments or personal data, isolated per company", async () => {
    const privateEmail = "sensitive-invitee@example.com";

    // 1) Success rows across companies (including an enterprise company).
    expect((await callTool(ada, "get_company_settings")).isError).not.toBe(true);
    expect((await callTool(ada, "invite_member", { email: privateEmail, role: "member" })).isError).not.toBe(true);
    expect((await callTool(ben, "get_company_settings")).isError).not.toBe(true);
    expect((await callTool(eve, "get_company_settings")).isError).not.toBe(true);

    // 2) Refused scope (tool and non-tool data method).
    expect((await fetchWorker(mcpRequest(readOnlyToken, "tools/call", {
      name: "create_order",
      arguments: { customerId: 1, items: [{ productId: 1, quantity: 1 }] },
    }))).status).toBe(403);
    expect((await fetchWorker(mcpRequest(bareToolsToken, "events/poll", { name: "order.created", cursor: null }))).status).toBe(403);

    // 3) Refused role (member calling admin tools, including list_audit_log).
    expect((await callTool(member, "list_company_members")).content[0].text).toContain("403 Forbidden");
    expect((await callTool(member, "list_audit_log")).content[0].text).toContain("403 Forbidden");

    // 4) Error row (missing order).
    expect((await callTool(ada, "get_order", { orderId: 999999 })).isError).toBe(true);

    // 5) Refused rate limit (exceed 20 writes/min in a fresh window so invite_member above is outside it).
    const now = Date.now() + 120_000;
    await runInDurableObject(userStateFor(env, ada), (instance) => { instance.now = () => now; });
    for (let i = 0; i < writeRateLimit; i++) {
      expect((await callTool(ada, "add_to_draft", { customerId: 1 })).isError).not.toBe(true);
    }
    const rateLimited = await callTool(ada, "add_to_draft", { customerId: 1 });
    expect(rateLimited.isError).toBe(true);
    expect(rateLimited.content[0].text).toContain("Rate limit reached");

    // Read Ada's audit log with pagination and filters.
    const page1 = await callTool(ada, "list_audit_log", { limit: 10 });
    expect(page1.isError).not.toBe(true);
    expect(page1.structuredContent.entries).toHaveLength(10);
    expect(page1.structuredContent.nextCursor).toBeTruthy();

    const allAda = (await callTool(ada, "list_audit_log", { limit: 100 })).structuredContent.entries as {
      id: number; actor: string; tool: string; result: string; requestId: string; createdAt: string;
    }[];
    const has = (actor: string, tool: string, result: string) =>
      allAda.some((row) => row.actor === actor && row.tool === tool && row.result === result);

    expect(has(ada.userId, "get_company_settings", "ok")).toBe(true);
    expect(has(ada.userId, "invite_member", "ok")).toBe(true);
    expect(has(ada.userId, "create_order", "refused")).toBe(true);
    expect(has(ada.userId, "events/poll", "refused")).toBe(true);
    expect(has(member.userId, "list_company_members", "refused")).toBe(true);
    expect(has(member.userId, "list_audit_log", "refused")).toBe(true);
    expect(has(ada.userId, "add_to_draft", "refused")).toBe(true);
    expect(has(ada.userId, "get_order", "error")).toBe(true);

    // Filtered query works.
    const onlyRefused = (await callTool(ada, "list_audit_log", { tool: "add_to_draft", result: "refused" })).structuredContent.entries;
    expect(onlyRefused).toHaveLength(1);

    // Never stores arguments, emails or personal data.
    const serialized = JSON.stringify(allAda);
    expect(serialized).not.toContain(privateEmail);
    expect(serialized).not.toContain("999999");

    // Isolated per company across shared and enterprise databases.
    expect(allAda.every(({ actor }) => actor === ada.userId || actor === member.userId)).toBe(true);
    const benAudit = (await callTool(ben, "list_audit_log", { limit: 50 })).structuredContent.entries as { actor: string }[];
    expect(benAudit.length).toBeGreaterThan(0);
    expect(benAudit.every(({ actor }) => actor === ben.userId)).toBe(true);
    const eveAudit = (await callTool(eve, "list_audit_log", { limit: 50 })).structuredContent.entries as { actor: string }[];
    expect(eveAudit.length).toBeGreaterThan(0);
    expect(eveAudit.every(({ actor }) => actor === eve.userId)).toBe(true);

    // Append-only for stockroom_app: cannot UPDATE or DELETE audit_log rows.
    await expect(forTenant(urls.app, ada, (q) => q("UPDATE audit_log SET result = 'ok' WHERE org_id = $1", [ada.orgId]))).rejects.toThrow("permission denied");
    await expect(forTenant(urls.app, ada, (q) => q("DELETE FROM audit_log WHERE org_id = $1", [ada.orgId]))).rejects.toThrow("permission denied");
  });

  it("keeps a completed write successful and logs safely when the audit log write fails", async () => {
    const errors: string[] = [];
    vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => { errors.push(JSON.stringify(args)); });

    // First connectionString read succeeds (the settings write); the second fails (the audit write).
    let calls = 0;
    const brokenAfterWrite = {
      get connectionString() {
        calls++;
        return calls === 1 ? urls.app : "postgres://audit-secret:audit-pass@127.0.0.1:1/broken";
      },
    } as Hyperdrive;
    const adaTenant: Tenant = { ...ada, role: "admin", tier: "shared", database: "HYPERDRIVE" };
    const customEnv: Env = { ...env, HYPERDRIVE: brokenAfterWrite };

    const response = await createMcpHandler(() => createServer(customEnv, adaTenant), { route: "/mcp" })
      .fetch(mcpRequest(ada, "tools/call", { name: "update_company_settings", arguments: { currency: "JPY" } }));
    const reply = (await readRpc<{ result: ToolResult }>(response)).result;
    expect(reply.isError).not.toBe(true);
    expect(reply.structuredContent.currency).toBe("JPY");

    // The write itself committed in Postgres, and the failed audit write was logged without secrets.
    expect((await callTool(ada, "get_company_settings")).structuredContent.currency).toBe("JPY");
    const logText = errors.join("\n");
    expect(logText).toContain("Audit log write failed");
    expect(logText).not.toMatch(/audit-secret|audit-pass|127\.0\.0\.1/);
  });
});

describe("scheduled service identity and background auditing", () => {
  it("runs scheduled cron under service:events-cron with least database rights and audits background work and mid-run refusals", async () => {
    // 1) stockroom_cron DB role has ONLY SELECT on tenants & event_outbox and INSERT on audit_log.
    const cronOpt = { role: "stockroom_cron" as const };
    await expect(forTenant(urls.app, ada, (q) => q("SELECT tier FROM tenants WHERE org_id = $1", [ada.orgId]), cronOpt)).resolves.toBeDefined();
    await expect(forTenant(urls.app, ada, (q) => q("SELECT count(*) FROM event_outbox WHERE org_id = $1", [ada.orgId]), cronOpt)).resolves.toBeDefined();
    await expect(forTenant(urls.app, ada, (q) =>
      q("INSERT INTO audit_log (org_id, actor, tool, result, request_id) VALUES ($1, $2, 'test:cron', 'ok', 'req-1')", [ada.orgId, serviceCronIdentity]),
    cronOpt)).resolves.toBeDefined();

    for (const deniedSql of [
      "SELECT count(*) FROM orders WHERE org_id = $1",
      "SELECT count(*) FROM customers WHERE org_id = $1",
      "SELECT count(*) FROM reports WHERE org_id = $1",
      "SELECT count(*) FROM audit_log WHERE org_id = $1",
      "UPDATE event_outbox SET sent_at = now() WHERE org_id = $1",
    ]) {
      await expect(forTenant(urls.app, ada, (q) => q(deniedSql, [ada.orgId]), cronOpt), deniedSql).rejects.toThrow("permission denied");
    }

    // 2) Scheduled cron sweep writes audit rows under service:events-cron (and publish consumer keeps that actor).
    await sql("DELETE FROM audit_log", [], urls.admin);
    await sql("DELETE FROM event_outbox WHERE org_id = $1", [ada.orgId]);
    await sql(
      `INSERT INTO event_outbox (org_id, event_id, position, name, data)
       VALUES ($1, 'evt_cron_audit', 1, 'order.created', '{"orderId":1001,"total":10,"customerName":"Cron"}'::jsonb)`,
      [ada.orgId],
    );
    const queuedEvents: EventQueueMessage[] = [];
    const EVENTS = {
      send: async (body: EventQueueMessage) => { queuedEvents.push(body); },
      sendBatch: async (items: Iterable<{ body: EventQueueMessage }>) => { for (const item of items) queuedEvents.push(item.body); },
    } as unknown as Queue<EventQueueMessage>;

    await worker.scheduled({} as ScheduledController, { ...env, EVENTS });
    const cronPub = queuedEvents.filter((m) => m.kind === "publish" && m.envelope.orgId === ada.orgId);
    expect(cronPub).toHaveLength(1);
    expect(cronPub[0].envelope.userId).toBe(serviceCronIdentity);

    await deliverQueue(eventsQueueName, cronPub, { ...env, EVENTS });
    const cronAudits = (await callTool(ada, "list_audit_log", { limit: 50 })).structuredContent.entries as { actor: string; tool: string; result: string }[];
    expect(cronAudits).toEqual(expect.arrayContaining([
      expect.objectContaining({ actor: serviceCronIdentity, tool: "scheduled:sweep_unsent_events", result: "ok" }),
      expect.objectContaining({ actor: serviceCronIdentity, tool: "background:events_publish", result: "ok" }),
    ]));

    // 3) Mid-run demotion on bulk import audits batch 1 as ok and batch 2 as refused.
    const rawDan = await connect("Dan");
    await join(ada.orgId, rawDan.userId, "admin");
    const dan = await connect("Dan", { browser: rawDan.browser, orgId: ada.orgId });

    const importMsgs: ImportMessage[] = [];
    const ORDER_IMPORTS = {
      send: async (body: ImportMessage) => { importMsgs.push(body); },
      sendBatch: async (items: Iterable<{ body: ImportMessage }>) => { for (const item of items) importMsgs.push(item.body); },
    } as unknown as Queue<ImportMessage>;
    const danTenant = (await resolveTenant(env, dan))!;
    const rows = Array.from({ length: 52 }, () => "1,1,1,2026-12-01");
    const startedImport = await confirmWith(async (args) => {
      const res = await createMcpHandler(() => createServer({ ...env, ORDER_IMPORTS }, danTenant), { route: "/mcp" })
        .fetch(mcpRequest(dan, "tools/call", { name: "bulk_import_orders", arguments: args }));
      return (await res.json<{ result: ToolResult }>()).result;
    }, { csv: `customer_id,product_id,quantity,order_date\n${rows.join("\n")}` });
    expect(startedImport.isError).not.toBe(true);
    expect(importMsgs).toHaveLength(2);

    await deliverQueue(importQueueName, [importMsgs[0]]);
    await setRole(ada.orgId, dan.userId, "member");
    await deliverQueue(importQueueName, [importMsgs[1]]);

    // 4) Mid-run approver demotion on a task-started report refuses publish and audits refused under the approver.
    await setRole(ada.orgId, dan.userId, "admin");
    await using workflow = await introspectWorkflow(env.SALES_REPORTS);
    const taskReply = await rpc(ada, "tools/call", { name: "generate_sales_report", arguments: { year: 2026 } }, modern, 1, tasksCapabilities);
    const taskId = taskReply.result.taskId as string;
    const [instance] = await workflow.get();
    await instance.waitForStepResult({ name: "save-report" });

    const handle = await env.SALES_REPORTS.get(taskId);
    await handle.pause();
    await instance.waitForStatus("paused");
    expect((await callConfirmedTool(dan, "approve_report", { runId: taskId })).isError).not.toBe(true);
    await setRole(ada.orgId, dan.userId, "member");
    await handle.resume();
    await instance.waitForStatus("complete");
    expect((await callTool(ada, "get_report_status", { runId: taskId })).structuredContent.status).toBe("refused");

    // 5) Mid-run subscriber removal stops webhook delivery and audits refused under the removed user.
    const rawSam = await connect("Sam");
    await join(ada.orgId, rawSam.userId, "member");
    const sam = await connect("Sam", { browser: rawSam.browser, orgId: ada.orgId });

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.startsWith("https://cloudflare-dns.com/dns-query")) {
        const type = new URL(url).searchParams.get("type");
        return Response.json({ Status: 0, Answer: type === "A" ? [{ type: 1, data: "93.184.216.34" }] : [] });
      }
      const parsed = JSON.parse(typeof init?.body === "string" ? init.body : "{}") as Record<string, unknown>;
      if (parsed.type === "verification") return Response.json({ challenge: parsed.challenge });
      return new Response("ok", { status: 200 });
    });

    const secret = `whsec_${btoa("0123456789abcdef0123456789abcdef")}`;
    await rpc(sam, "events/subscribe", {
      name: "order.created",
      delivery: { mode: "webhook", url: "https://sam-audit.example.com/hook", secret },
    });
    const deliverMsg: EventQueueMessage = {
      kind: "deliver",
      envelope: { orgId: ada.orgId, userId: sam.userId, requestId: crypto.randomUUID() },
      subscriptionId: (await eventSubscriptionsFor(env, ada).listMatching("order.created"))[0].id,
      position: 999,
      eventId: "evt_removed_audit",
      name: "order.created",
      timestamp: new Date().toISOString(),
      data: { orderId: 1001, total: 10, customerName: "Test" },
    };
    await leave(ada.orgId, sam.userId);
    await deliverQueue(eventsQueueName, [deliverMsg]);

    // Confirm every background outcome was audited in Ada's company.
    const bgAudits = (await callTool(ada, "list_audit_log", { limit: 100 })).structuredContent.entries as { actor: string; tool: string; result: string }[];
    expect(bgAudits).toEqual(expect.arrayContaining([
      expect.objectContaining({ actor: dan.userId, tool: "background:bulk_import", result: "ok" }),
      expect.objectContaining({ actor: dan.userId, tool: "background:bulk_import", result: "refused" }),
      expect.objectContaining({ actor: dan.userId, tool: "background:sales_report", result: "refused" }),
      expect.objectContaining({ actor: sam.userId, tool: "background:event_delivery", result: "refused" }),
    ]));
  });
});
