import { createMcpHandler } from "agents/mcp/server";
import { runInDurableObject } from "cloudflare:test";
import { env, tracing } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { copyDemo } from "../scripts/copy-demo";
import { mcpScope, scopes } from "../src/auth";
import { withSpan } from "../src/observability";
import type { ToolCallLog } from "../src/observability";
import { createServer } from "../src/server";
import type { Tenant } from "../src/tenant";
import { userStateFor, writeRateLimit } from "../src/user-state";
import { callTool, mcpRequest } from "./mcp-http";
import { connect, fetchWorker } from "./oauth";
import type { Person } from "./oauth";
import { envWith, sql, urls } from "./sql";

const allowedLogKeys = ["durationMs", "errorType", "orgId", "requestId", "result", "tool", "userId"];

let ada: Person;
let staffUser: Person;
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
  const rawStaff = await connect("StaffObs");
  await env.AUTH_DB.prepare("INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, 'member', ?)")
    .bind(crypto.randomUUID(), ada.orgId, rawStaff.userId, new Date().toISOString()).run();
  staffUser = await connect("StaffObs", { browser: rawStaff.browser, orgId: ada.orgId });
  readOnlyToken = await connect("Ada", { browser: ada.browser, orgId: ada.orgId, scope: `openid ${mcpScope} ${scopes.read}` });
  await copyDemo(urls.owner, ada.orgId);
});

beforeEach(async () => {
  vi.restoreAllMocks();
  for (const person of [ada, staffUser]) {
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
    const searchNeedle = "secret-sku-needle-42";

    expect((await callTool(ada, "list_stock", { search: searchNeedle })).isError).not.toBe(true);
    expect((await callTool(ada, "invite_member", { email: privateEmail, role: "staff" })).isError).not.toBe(true);
    expect((await callTool(ada, "get_purchase_order", { poId: 999888 })).isError).toBe(true);
    expect((await callTool(staffUser, "list_company_members")).content[0].text).toContain("403 Forbidden");
    expect((await callTool(ada, "clear_po_draft", { confirmationToken: "bad-token", confirmationText: "clear" })).isError).toBe(true);

    expect((await fetchWorker(mcpRequest(readOnlyToken, "tools/call", {
      name: "record_stock_movement",
      arguments: { productId: 1, quantityDelta: 1, reason: "adjustment" },
    }))).status).toBe(403);

    const future = Date.now() + 120_000;
    await runInDurableObject(userStateFor(env, ada), (instance) => { instance.now = () => future; });
    for (let i = 0; i < writeRateLimit; i++) {
      expect((await callTool(ada, "add_to_po_draft", { supplierId: 1 })).isError).not.toBe(true);
    }
    expect((await callTool(ada, "add_to_po_draft", { supplierId: 1 })).content[0].text).toContain("Rate limit reached");

    const brokenUrl = "postgres://obs-secret:obs-pass@127.0.0.1:1/broken";
    const adaTenant: Tenant = { ...ada, role: "manager" };
    await createMcpHandler(() => createServer(envWith(brokenUrl), adaTenant), { route: "/mcp" })
      .fetch(mcpRequest(ada, "tools/call", { name: "list_suppliers", arguments: {} }));

    const entries = logs.parsed();
    expect(entries.length).toBeGreaterThanOrEqual(8);
    for (const entry of entries) assertExactLogShape(entry);

    expect(entries).toEqual(expect.arrayContaining([
      expect.objectContaining({ tool: "list_stock", orgId: ada.orgId, userId: ada.userId, result: "ok", errorType: null }),
      expect.objectContaining({ tool: "invite_member", orgId: ada.orgId, userId: ada.userId, result: "ok", errorType: null }),
      expect.objectContaining({ tool: "get_purchase_order", orgId: ada.orgId, userId: ada.userId, result: "error", errorType: "ToolError" }),
      expect.objectContaining({ tool: "list_company_members", orgId: ada.orgId, userId: staffUser.userId, result: "refused", errorType: "Forbidden" }),
      expect.objectContaining({ tool: "clear_po_draft", orgId: ada.orgId, userId: ada.userId, result: "refused", errorType: "ConfirmationRefused" }),
      expect.objectContaining({ tool: "record_stock_movement", orgId: ada.orgId, userId: ada.userId, result: "refused", errorType: "InsufficientScope" }),
      expect.objectContaining({ tool: "add_to_po_draft", orgId: ada.orgId, userId: ada.userId, result: "refused", errorType: "RateLimitExceeded" }),
      expect.objectContaining({ tool: "list_suppliers", orgId: ada.orgId, userId: ada.userId, result: "error", errorType: expect.any(String) }),
    ]));

    const auditRows = await sql(
      `SELECT actor, tool, result, request_id AS "requestId" FROM audit_log WHERE org_id = $1`,
      [ada.orgId],
    ) as { actor: string; tool: string; result: string; requestId: string }[];
    const auditById = new Map(auditRows.map((row) => [row.requestId, row]));
    for (const entry of entries.filter((e) => e.tool !== "list_suppliers")) {
      expect(auditById.get(entry.requestId)).toEqual({
        actor: entry.userId,
        tool: entry.tool,
        result: entry.result,
        requestId: entry.requestId,
      });
    }

    const rawText = logs.raw.join("\n");
    for (const sensitive of [privateEmail, searchNeedle, "999888", "obs-secret", "obs-pass", env.BETTER_AUTH_SECRET, env.REQUEST_STATE_SECRET, ada.token]) {
      expect(rawText).not.toContain(sensitive);
    }
  });
});

describe("custom tracing spans", () => {
  it("opens Cloudflare tracing spans around tools and database transactions without leaking secrets", async () => {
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

    expect((await callTool(ada, "get_company_settings")).isError).not.toBe(true);
    expect(recorded.some((s) => s.name === "mcp.tool" && s.attributes["mcp.tool"] === "get_company_settings")).toBe(true);
    expect(recorded.some((s) => s.name === "db.transaction" && s.attributes["db.binding"] === "HYPERDRIVE")).toBe(true);

    await expect(withSpan("test.failure", { "tenant.org_id": ada.orgId }, async () => {
      throw new TypeError("postgres://span-secret:span-pass@127.0.0.1/db");
    })).rejects.toThrow("span-secret");

    const failureSpan = recorded.find((s) => s.name === "test.failure");
    expect(failureSpan?.attributes["error.type"]).toBe("TypeError");
    expect(failureSpan?.statuses).toContainEqual({ code: "error", message: "TypeError" });
    expect(JSON.stringify(recorded)).not.toMatch(/span-secret|span-pass|127\.0\.0\.1/);
  });
});
