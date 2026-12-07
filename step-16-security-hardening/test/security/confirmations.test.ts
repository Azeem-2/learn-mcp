import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { introspectWorkflow, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { copyDemo } from "../../scripts/copy-demo";
import { confirmationTtlSeconds } from "../../src/confirm";
import { createServer } from "../../src/server";
import type { Tenant } from "../../src/tenant";
import { userStateFor } from "../../src/user-state";
import {
  callConfirmedTool,
  callTool,
  elicitationCapabilities,
  expectedConfirmationText,
  legacy,
  mcpRequest,
  modern,
  readRpc,
  rpc,
} from "../mcp-http";
import type { ToolResult } from "../mcp-http";
import { connect } from "../oauth";
import type { Person } from "../oauth";
import { sql, urls } from "../sql";

let ada: Person; // Admin of company A.
let colleague: Person; // Second admin of company A.
let member: Person; // Plain member of company A.
let ben: Person; // Admin of company B.

const join = (orgId: string, userId: string, role: string) => env.AUTH_DB
  .prepare("INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)")
  .bind(crypto.randomUUID(), orgId, userId, role, new Date().toISOString()).run();

async function resetUserState(...people: Person[]) {
  for (const person of people) {
    await runInDurableObject(userStateFor(env, person), async (_, state) => {
      const hasWrites = [...state.storage.sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'write_calls'")].length > 0;
      if (hasWrites) state.storage.sql.exec("DELETE FROM write_calls");
    });
  }
}

async function createTestOrder(person: Person, quantity = 2): Promise<{ orderId: number; total: number }> {
  const { order } = (await callTool(person, "create_order", { customerId: 1, items: [{ productId: 1, quantity }] })).structuredContent;
  return { orderId: order.orderId, total: order.total };
}

// Sends a modern elicitation retry carrying requestState and/or inputResponses.
async function retryElicit(
  person: Person,
  name: string,
  args: Record<string, unknown>,
  options: { requestState?: string; inputResponses?: Record<string, unknown>; capabilities?: Record<string, unknown> },
) {
  const params: Record<string, unknown> = { name, arguments: args };
  if (options.requestState !== undefined) params.requestState = options.requestState;
  if (options.inputResponses !== undefined) params.inputResponses = options.inputResponses;
  return (await rpc(person, "tools/call", params, modern, 2, options.capabilities ?? elicitationCapabilities)).result;
}

const acceptAnswer = (text: string) => ({ confirm: { action: "accept", content: { confirmation: text } } });

beforeAll(async () => {
  [ada, ben] = [await connect("Ada"), await connect("Ben")];
  const rawColleague = await connect("Colleague");
  const rawMember = await connect("Member");
  await join(ada.orgId, rawColleague.userId, "admin");
  await join(ada.orgId, rawMember.userId, "member");
  colleague = await connect("Colleague", { browser: rawColleague.browser, orgId: ada.orgId });
  member = await connect("Member", { browser: rawMember.browser, orgId: ada.orgId });
  await copyDemo(urls.owner, ada.orgId);
  await copyDemo(urls.owner, ben.orgId);
});

beforeEach(async () => {
  vi.restoreAllMocks();
  await resetUserState(ada, colleague, member, ben);
});

afterEach(() => vi.restoreAllMocks());

describe("cancel_order and totals", () => {
  it("cancels an order through elicitation and excludes it from lists, summaries, business questions and reports", async () => {
    const beforeSummary = (await callTool(ada, "get_sales_summary", { groupBy: "month", from: "2026-01-01", to: "2026-12-31" })).structuredContent;
    const { orderId, total } = await createTestOrder(ada, 5);
    const withOrder = (await callTool(ada, "get_sales_summary", { groupBy: "month", from: "2026-01-01", to: "2026-12-31" })).structuredContent;
    expect(withOrder.totalRevenue).toBeCloseTo(beforeSummary.totalRevenue + total, 2);

    // Non-admin is refused before confirmation even starts.
    const memberRefused = await rpc(member, "tools/call", { name: "cancel_order", arguments: { orderId } }, modern, 1, elicitationCapabilities);
    expect(memberRefused.result.isError).toBe(true);
    expect(memberRefused.result.content[0].text).toContain("403 Forbidden");

    // First call with elicitation capability returns input_required with form schema and sealed requestState.
    const first = (await rpc(ada, "tools/call", { name: "cancel_order", arguments: { orderId } }, modern, 1, elicitationCapabilities)).result;
    expect(first.resultType).toBe("input_required");
    expect(typeof first.requestState).toBe("string");
    expect(first.inputRequests.confirm.method).toBe("elicitation/create");
    expect(first.inputRequests.confirm.params.mode).toBe("form");
    expect(first.inputRequests.confirm.params.message).toContain(String(orderId));

    // Retry with requestState and typed order number succeeds.
    const confirmed = await retryElicit(ada, "cancel_order", { orderId }, {
      requestState: first.requestState,
      inputResponses: acceptAnswer(String(orderId)),
    });
    expect(confirmed.isError).not.toBe(true);
    expect(confirmed.structuredContent).toEqual({ orderId, cancelled: true });

    // The audit log records the confirmation request as "pending" and only the confirmed call as "ok".
    const cancelRows = (await callTool(ada, "list_audit_log", { tool: "cancel_order", limit: 10 })).structuredContent.entries as { result: string }[];
    expect(cancelRows.slice(0, 2).map((row) => row.result)).toEqual(["ok", "pending"]);

    // get_order shows cancelled: true, while list_orders and totals leave the cancelled order out.
    expect((await callTool(ada, "get_order", { orderId })).structuredContent.order.cancelled).toBe(true);
    const listed = (await callTool(ada, "list_orders", { limit: 25 })).structuredContent.orders as { orderId: number }[];
    expect(listed.some((order) => order.orderId === orderId)).toBe(false);
    const afterSummary = (await callTool(ada, "get_sales_summary", { groupBy: "month", from: "2026-01-01", to: "2026-12-31" })).structuredContent;
    expect(afterSummary.totalRevenue).toBeCloseTo(beforeSummary.totalRevenue, 2);

    // Business questions and Workflow sales reports also leave cancelled orders out.
    const largest = (await callTool(ada, "answer_business_question", { question: "largest_orders" })).structuredContent.rows as { order_id: number }[];
    expect(largest.some((row) => row.order_id === orderId)).toBe(false);

    await using workflow = await introspectWorkflow(env.SALES_REPORTS);
    const { runId } = (await callTool(ada, "start_sales_report", { year: 2026 })).structuredContent;
    const [instance] = await workflow.get();
    await instance.waitForStepResult({ name: "save-report" });
    const report = (await callTool(ada, "get_report_status", { runId })).structuredContent;
    expect(report.summary.totalRevenue).toBeCloseTo(beforeSummary.totalRevenue, 2);

    // Cancelling an already-cancelled order is refused.
    const again = await callConfirmedTool(ada, "cancel_order", { orderId });
    expect(again.isError).toBe(true);
    expect(again.content[0].text).toContain("already cancelled");
  });
});

describe("confirmation refusals on elicitation", () => {
  it("refuses missing state, changed arguments, wrong tool, expired, replayed, another user, another company, wrong word and decline", async () => {
    const orderA = await createTestOrder(ada);
    const orderB = await createTestOrder(ada);
    // Ensure Ben also has the exact same order number to prove cross-company state cannot be replayed.
    await sql("INSERT INTO orders (org_id, order_id, order_date, customer_id) VALUES ($1, $2, '2026-12-01', 1) ON CONFLICT DO NOTHING", [ben.orgId, orderA.orderId]);
    await sql("INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price) VALUES ($1, $2, 1, 1, 10) ON CONFLICT DO NOTHING", [ben.orgId, orderA.orderId]);

    const ask = async (orderId: number) => {
      const reply = (await rpc(ada, "tools/call", { name: "cancel_order", arguments: { orderId } }, modern, 1, elicitationCapabilities)).result;
      expect(reply.resultType).toBe("input_required");
      return reply.requestState as string;
    };

    const stateA = await ask(orderA.orderId);

    // 1) Missing requestState on retry (inputResponses sent without requestState).
    const missing = await retryElicit(ada, "cancel_order", { orderId: orderA.orderId }, {
      inputResponses: acceptAnswer(String(orderA.orderId)),
    });
    expect(missing.isError).toBe(true);
    expect(missing.content[0].text).toMatch(/missing confirmation state/i);

    // 2) Changed arguments (orderB instead of orderA).
    const changed = await retryElicit(ada, "cancel_order", { orderId: orderB.orderId }, {
      requestState: stateA,
      inputResponses: acceptAnswer(String(orderB.orderId)),
    });
    expect(changed.isError).toBe(true);
    expect(changed.content[0].text).toMatch(/invalid, expired, or does not match/i);

    // 3) Wrong tool (reusing cancel_order state on clear_draft).
    const wrongTool = await retryElicit(ada, "clear_draft", {}, {
      requestState: stateA,
      inputResponses: acceptAnswer("clear"),
    });
    expect(wrongTool.isError).toBe(true);
    expect(wrongTool.content[0].text).toMatch(/invalid, expired, or does not match/i);

    // 4) Another user in the same company.
    const otherUser = await retryElicit(colleague, "cancel_order", { orderId: orderA.orderId }, {
      requestState: stateA,
      inputResponses: acceptAnswer(String(orderA.orderId)),
    });
    expect(otherUser.isError).toBe(true);
    expect(otherUser.content[0].text).toMatch(/invalid, expired, or does not match/i);

    // 5) A user from another company.
    const otherCompany = await retryElicit(ben, "cancel_order", { orderId: orderA.orderId }, {
      requestState: stateA,
      inputResponses: acceptAnswer(String(orderA.orderId)),
    });
    expect(otherCompany.isError).toBe(true);
    expect(otherCompany.content[0].text).toMatch(/invalid, expired, or does not match/i);

    // 6) Wrong typed word.
    const wrongWord = await retryElicit(ada, "cancel_order", { orderId: orderA.orderId }, {
      requestState: stateA,
      inputResponses: acceptAnswer("wrong"),
    });
    expect(wrongWord.isError).toBe(true);
    expect(wrongWord.content[0].text).toContain(String(orderA.orderId));

    // 7) Declined elicitation.
    const declined = await retryElicit(ada, "cancel_order", { orderId: orderA.orderId }, {
      requestState: stateA,
      inputResponses: { confirm: { action: "decline" } },
    });
    expect(declined.isError).toBe(true);
    expect(declined.content[0].text).toMatch(/cancelled|declined/i);

    // 8) Expired after 5 minutes (advance Date.now past 300s while keeping the 1h OAuth token valid).
    const stateToExpire = await ask(orderA.orderId);
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now + (confirmationTtlSeconds + 5) * 1000);
    const expired = await retryElicit(ada, "cancel_order", { orderId: orderA.orderId }, {
      requestState: stateToExpire,
      inputResponses: acceptAnswer(String(orderA.orderId)),
    });
    vi.restoreAllMocks();
    expect(expired.isError).toBe(true);
    expect(expired.content[0].text).toMatch(/invalid, expired, or does not match/i);

    // Order A is still active after every refusal above.
    expect((await callTool(ada, "get_order", { orderId: orderA.orderId })).structuredContent.order.cancelled).toBe(false);

    // 9) Valid confirmation succeeds once, and replaying the same state is refused.
    const valid = await retryElicit(ada, "cancel_order", { orderId: orderA.orderId }, {
      requestState: stateA,
      inputResponses: acceptAnswer(String(orderA.orderId)),
    });
    expect(valid.isError).not.toBe(true);
    await sql("UPDATE orders SET cancelled_at = NULL WHERE org_id = $1 AND order_id = $2", [ada.orgId, orderA.orderId]);
    const replayed = await retryElicit(ada, "cancel_order", { orderId: orderA.orderId }, {
      requestState: stateA,
      inputResponses: acceptAnswer(String(orderA.orderId)),
    });
    expect(replayed.isError).toBe(true);
    expect(replayed.content[0].text).toMatch(/already used/i);
    expect((await callTool(ada, "get_order", { orderId: orderA.orderId })).structuredContent.order.cancelled).toBe(false);
  });
});

describe("confirmation refusals on the fallback and capability detection", () => {
  it("refuses missing token, changed arguments, expired, replayed, another user, another company and wrong word on the fallback", async () => {
    const orderA = await createTestOrder(ada);
    const orderB = await createTestOrder(ada);
    await sql("INSERT INTO orders (org_id, order_id, order_date, customer_id) VALUES ($1, $2, '2026-12-01', 1) ON CONFLICT DO NOTHING", [ben.orgId, orderA.orderId]);
    await sql("INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price) VALUES ($1, $2, 1, 1, 10) ON CONFLICT DO NOTHING", [ben.orgId, orderA.orderId]);

    // Modern client without elicitation gets the fallback summary and sealed confirmationToken.
    const first = await callTool(ada, "cancel_order", { orderId: orderA.orderId }, modern, 1, {});
    expect(first.isError).not.toBe(true);
    expect(first.structuredContent).toMatchObject({ confirmationRequired: true });
    const tokenA = first.structuredContent.confirmationToken as string;
    expect(expectedConfirmationText(first.structuredContent.prompt)).toBe(String(orderA.orderId));

    // 1) Missing confirmationToken when confirmationText is sent.
    const missing = await callTool(ada, "cancel_order", { orderId: orderA.orderId, confirmationText: String(orderA.orderId) });
    expect(missing.isError).toBe(true);
    expect(missing.content[0].text).toMatch(/missing confirmationToken/i);

    // 2) Changed arguments.
    const changed = await callTool(ada, "cancel_order", { orderId: orderB.orderId, confirmationToken: tokenA, confirmationText: String(orderB.orderId) });
    expect(changed.isError).toBe(true);
    expect(changed.content[0].text).toMatch(/invalid, expired, or does not match/i);

    // 3) Another user in the same company.
    const otherUser = await callTool(colleague, "cancel_order", { orderId: orderA.orderId, confirmationToken: tokenA, confirmationText: String(orderA.orderId) });
    expect(otherUser.isError).toBe(true);
    expect(otherUser.content[0].text).toMatch(/invalid, expired, or does not match/i);

    // 4) A user from another company.
    const otherCompany = await callTool(ben, "cancel_order", { orderId: orderA.orderId, confirmationToken: tokenA, confirmationText: String(orderA.orderId) });
    expect(otherCompany.isError).toBe(true);
    expect(otherCompany.content[0].text).toMatch(/invalid, expired, or does not match/i);

    // 5) Wrong typed word.
    const wrongWord = await callTool(ada, "cancel_order", { orderId: orderA.orderId, confirmationToken: tokenA, confirmationText: "wrong" });
    expect(wrongWord.isError).toBe(true);
    expect(wrongWord.content[0].text).toContain(String(orderA.orderId));

    // 6) Expired after 5 minutes.
    const expFirst = await callTool(ada, "cancel_order", { orderId: orderA.orderId });
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now + (confirmationTtlSeconds + 5) * 1000);
    const expired = await callTool(ada, "cancel_order", {
      orderId: orderA.orderId,
      confirmationToken: expFirst.structuredContent.confirmationToken,
      confirmationText: String(orderA.orderId),
    });
    vi.restoreAllMocks();
    expect(expired.isError).toBe(true);
    expect(expired.content[0].text).toMatch(/invalid, expired, or does not match/i);

    // 7) Fallback token cannot be replayed through elicitation either (mode is bound).
    const crossMode = await retryElicit(ada, "cancel_order", { orderId: orderA.orderId }, {
      requestState: tokenA,
      inputResponses: acceptAnswer(String(orderA.orderId)),
    });
    expect(crossMode.isError).toBe(true);
    expect(crossMode.content[0].text).toMatch(/invalid, expired, or does not match/i);

    // 8) Valid fallback succeeds once and replay is refused.
    const valid = await callTool(ada, "cancel_order", { orderId: orderA.orderId, confirmationToken: tokenA, confirmationText: String(orderA.orderId) });
    expect(valid.isError).not.toBe(true);
    expect(valid.structuredContent).toEqual({ orderId: orderA.orderId, cancelled: true });

    await sql("UPDATE orders SET cancelled_at = NULL WHERE org_id = $1 AND order_id = $2", [ada.orgId, orderA.orderId]);
    const replayed = await callTool(ada, "cancel_order", { orderId: orderA.orderId, confirmationToken: tokenA, confirmationText: String(orderA.orderId) });
    expect(replayed.isError).toBe(true);
    expect(replayed.content[0].text).toMatch(/already used/i);
  });

  it("spends the confirmation before acting and tells the user to start again when the action fails", async () => {
    const { orderId } = await createTestOrder(ada);
    const first = await callTool(ada, "cancel_order", { orderId });
    const token = first.structuredContent.confirmationToken as string;

    // Simulate a database failure during the confirmed action after the confirmation is spent.
    vi.spyOn(console, "error").mockImplementation(() => {});
    const brokenTenant: Tenant = { ...ada, role: "admin", tier: "shared", database: "HYPERDRIVE" };
    // Run the initial read against the real DB, then fail only the UPDATE step via a custom broken handler on clear_draft.
    const draftFirst = await callTool(ada, "clear_draft", {});
    const draftToken = draftFirst.structuredContent.confirmationToken as string;
    const realStub = userStateFor(env, ada);
    const failingClearEnv: Env = {
      ...env,
      USER_STATE: {
        idFromName: (name: string) => env.USER_STATE.idFromName(name),
        get: () => ({
          checkWriteRateLimit: () => realStub.checkWriteRateLimit(),
          getDraft: () => realStub.getDraft(),
          spendConfirmation: (id: string, exp: number) => realStub.spendConfirmation(id, exp),
          clearDraft: async () => { throw new Error("Simulated clear failure"); },
        }),
      } as unknown as Env["USER_STATE"],
    };
    const failingHandler = createMcpHandler(() => createServer(failingClearEnv, brokenTenant), { route: "/mcp" });
    const failedResponse = await failingHandler.fetch(mcpRequest(ada, "tools/call", {
      name: "clear_draft",
      arguments: { confirmationToken: draftToken, confirmationText: "clear" },
    }));
    const failed = (await readRpc<{ result: ToolResult }>(failedResponse)).result;
    expect(failed.isError).toBe(true);
    expect(failed.content[0].text).toMatch(/start again/i);

    // Replaying that exact confirmation after the failure must be refused because it was spent before acting.
    const retryAfterFail = await callTool(ada, "clear_draft", { confirmationToken: draftToken, confirmationText: "clear" });
    expect(retryAfterFail.isError).toBe(true);
    expect(retryAfterFail.content[0].text).toMatch(/already used/i);

    // Same for a business-error failure inside a confirmed action: spend happens before the action runs,
    // so the error tells the user to start again and replaying that confirmation is refused.
    const rmFirst = await callTool(ada, "remove_member", { email: "nobody@example.com" });
    const rmToken = rmFirst.structuredContent.confirmationToken as string;
    const rmFailed = await callTool(ada, "remove_member", { email: "nobody@example.com", confirmationToken: rmToken, confirmationText: "nobody@example.com" });
    expect(rmFailed.isError).toBe(true);
    expect(rmFailed.content[0].text).toMatch(/start again/i);
    const rmReplay = await callTool(ada, "remove_member", { email: "nobody@example.com", confirmationToken: rmToken, confirmationText: "nobody@example.com" });
    expect(rmReplay.isError).toBe(true);
    expect(rmReplay.content[0].text).toMatch(/already used/i);

    // Racing cancel_order: when another admin cancels the order after confirmation was requested, it refuses cleanly.
    await sql("UPDATE orders SET cancelled_at = now() WHERE org_id = $1 AND order_id = $2", [ada.orgId, orderId]);
    const raced = await callTool(ada, "cancel_order", { orderId, confirmationToken: token, confirmationText: String(orderId) });
    expect(raced.isError).toBe(true);
    expect(raced.content[0].text).toContain("already cancelled");
  });

  it("decides elicitation vs fallback from declared client capabilities on both protocol versions", async () => {
    // 1) Modern 2026-07-28: bare elicitation: {} implies form support -> input_required.
    const bareModern = (await rpc(ada, "tools/call", { name: "clear_draft", arguments: {} }, modern, 1, { elicitation: {} })).result;
    expect(bareModern.resultType).toBe("input_required");

    // 2) Modern 2026-07-28: url-only elicitation does NOT declare form support -> fallback.
    const urlOnlyModern = await callTool(ada, "clear_draft", {}, modern, 2, { elicitation: { url: {} } });
    expect(urlOnlyModern.structuredContent?.confirmationRequired).toBe(true);

    // 3) Legacy 2025-11-25 over stateless HTTP (no declared capabilities) -> fallback works end-to-end.
    const legacyFirst = await callTool(ada, "clear_draft", {}, legacy, 3);
    expect(legacyFirst.structuredContent?.confirmationRequired).toBe(true);
    const legacyDone = await callTool(ada, "clear_draft", {
      confirmationToken: legacyFirst.structuredContent.confirmationToken,
      confirmationText: "clear",
    }, legacy, 4);
    expect(legacyDone.isError).not.toBe(true);
    expect(legacyDone.structuredContent).toEqual({ cleared: false });

    // 4) Legacy 2025-11-25 over a connected transport: initialize capabilities control elicitation vs fallback.
    const tenant: Tenant = { ...ada, role: "admin", tier: "shared", database: "HYPERDRIVE" };
    for (const [withForm, expectedMode] of [[true, "elicit"], [false, "fallback"]] as const) {
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      const server = createServer(env, tenant);
      const client = new Client(
        { name: "legacy-test", version: "1.0.0" },
        { capabilities: withForm ? { elicitation: { form: {} } } : {} },
      );
      let elicited = false;
      if (withForm) {
        client.setRequestHandler("elicitation/create", async () => {
          elicited = true;
          return { action: "accept" as const, content: { confirmation: "clear" } };
        });
      }
      await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
      const result = await client.callTool({ name: "clear_draft", arguments: {} }) as ToolResult;
      await Promise.all([client.close(), server.close()]);

      if (expectedMode === "elicit") {
        expect(elicited).toBe(true);
        expect(result.isError).not.toBe(true);
        expect(result.structuredContent).toEqual({ cleared: false });
      } else {
        expect(elicited).toBe(false);
        expect(result.structuredContent?.confirmationRequired).toBe(true);
      }
    }
  });

  it("requires confirmation on all six destructive or irreversible tools", async () => {
    const { orderId } = await createTestOrder(ada);
    const toolsToCheck: [string, Record<string, unknown>, string][] = [
      ["cancel_order", { orderId }, String(orderId)],
      ["remove_member", { email: "colleague@example.com" }, "colleague@example.com"],
      ["add_policy_document", { name: "returns", text: "Return within 30 days." }, "returns"],
      ["clear_draft", {}, "clear"],
      ["approve_report", { runId: crypto.randomUUID() }, "approve"],
      ["bulk_import_orders", { csv: "customer_id,product_id,quantity,order_date\n1,1,1,2026-11-01" }, "import"],
    ];

    for (const [name, args, expectedWord] of toolsToCheck) {
      const elicited = (await rpc(ada, "tools/call", { name, arguments: args }, modern, 1, elicitationCapabilities)).result;
      expect(elicited.resultType, `${name} elicit`).toBe("input_required");
      expect(elicited.inputRequests.confirm.params.message, `${name} elicit`).toContain(expectedWord);

      const fallback = await callTool(ada, name, args, modern, 2, {});
      expect(fallback.structuredContent?.confirmationRequired, `${name} fallback`).toBe(true);
      expect(expectedConfirmationText(fallback.structuredContent.prompt), `${name} fallback`).toBe(expectedWord);
    }
  });
});
