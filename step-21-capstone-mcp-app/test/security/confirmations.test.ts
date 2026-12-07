import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { copyDemo } from "../../scripts/copy-demo";
import { confirmationTtlSeconds } from "../../src/confirm";
import { createServer } from "../../src/server";
import type { Tenant } from "../../src/tenant";
import { userStateFor } from "../../src/user-state";
import {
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

let ada: Person; // Manager 1 of company A.
let colleague: Person; // Manager 2 of company A.
let ben: Person; // Manager of company B.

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

async function createSubmittedPo(person: Person): Promise<number> {
  await callTool(person, "add_to_po_draft", { supplierId: 1, locationId: 1, items: [{ productId: 1, quantity: 20 }] });
  const res = await callTool(person, "submit_po_draft");
  return res.structuredContent.order.poId as number;
}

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
  await join(ada.orgId, rawColleague.userId, "admin");
  colleague = await connect("Colleague", { browser: rawColleague.browser, orgId: ada.orgId });
  await copyDemo(urls.owner, ada.orgId, "stockroom-northwind");
  await copyDemo(urls.owner, ben.orgId, "stockroom-harbor");
});

beforeEach(async () => {
  vi.restoreAllMocks();
  await resetUserState(ada, colleague, ben);
});

afterEach(() => vi.restoreAllMocks());

describe("confirmation refusals on elicitation", () => {
  it("refuses missing state, changed arguments, wrong tool, expired, replayed, another user, another company, wrong word and decline", async () => {
    const poA = await createSubmittedPo(colleague);
    const poB = await createSubmittedPo(colleague);
    await sql("INSERT INTO purchase_orders (org_id, po_id, supplier_id, location_id, status, submitted_by) VALUES ($1, $2, 1, 1, 'submitted', 'seed') ON CONFLICT DO NOTHING", [ben.orgId, poA]);

    const ask = async (poId: number) => {
      const reply = (await rpc(ada, "tools/call", { name: "cancel_purchase_order", arguments: { poId } }, modern, 1, elicitationCapabilities)).result;
      expect(reply.resultType).toBe("input_required");
      return reply.requestState as string;
    };

    const stateA = await ask(poA);

    // 1) Missing requestState on retry.
    const missing = await retryElicit(ada, "cancel_purchase_order", { poId: poA }, { inputResponses: acceptAnswer(String(poA)) });
    expect(missing.isError).toBe(true);
    expect(missing.content[0].text).toMatch(/missing confirmation state/i);

    // 2) Changed arguments.
    const changed = await retryElicit(ada, "cancel_purchase_order", { poId: poB }, { requestState: stateA, inputResponses: acceptAnswer(String(poB)) });
    expect(changed.isError).toBe(true);
    expect(changed.content[0].text).toMatch(/invalid, expired, or does not match/i);

    // 3) Wrong tool.
    const wrongTool = await retryElicit(ada, "clear_po_draft", {}, { requestState: stateA, inputResponses: acceptAnswer("clear") });
    expect(wrongTool.isError).toBe(true);
    expect(wrongTool.content[0].text).toMatch(/invalid, expired, or does not match/i);

    // 4) Another user in the same company.
    const otherUser = await retryElicit(colleague, "cancel_purchase_order", { poId: poA }, { requestState: stateA, inputResponses: acceptAnswer(String(poA)) });
    expect(otherUser.isError).toBe(true);
    expect(otherUser.content[0].text).toMatch(/invalid, expired, or does not match/i);

    // 5) Another company.
    const otherCompany = await retryElicit(ben, "cancel_purchase_order", { poId: poA }, { requestState: stateA, inputResponses: acceptAnswer(String(poA)) });
    expect(otherCompany.isError).toBe(true);
    expect(otherCompany.content[0].text).toMatch(/invalid, expired, or does not match/i);

    // 6) Wrong typed word.
    const wrongWord = await retryElicit(ada, "cancel_purchase_order", { poId: poA }, { requestState: stateA, inputResponses: acceptAnswer("wrong") });
    expect(wrongWord.isError).toBe(true);
    expect(wrongWord.content[0].text).toContain(String(poA));

    // 7) Declined elicitation.
    const declined = await retryElicit(ada, "cancel_purchase_order", { poId: poA }, { requestState: stateA, inputResponses: { confirm: { action: "decline" } } });
    expect(declined.isError).toBe(true);
    expect(declined.content[0].text).toMatch(/cancelled|declined/i);

    // 8) Expired after 5 minutes.
    const stateToExpire = await ask(poA);
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now + (confirmationTtlSeconds + 5) * 1000);
    const expired = await retryElicit(ada, "cancel_purchase_order", { poId: poA }, { requestState: stateToExpire, inputResponses: acceptAnswer(String(poA)) });
    vi.restoreAllMocks();
    expect(expired.isError).toBe(true);
    expect(expired.content[0].text).toMatch(/invalid, expired, or does not match/i);

    // PO is still submitted after every refusal above.
    expect((await callTool(ada, "get_purchase_order", { poId: poA })).structuredContent.order.status).toBe("submitted");

    // 9) Valid confirmation succeeds once, and replaying the same state is refused.
    const valid = await retryElicit(ada, "cancel_purchase_order", { poId: poA }, { requestState: stateA, inputResponses: acceptAnswer(String(poA)) });
    expect(valid.isError).not.toBe(true);
    await sql("UPDATE purchase_orders SET status = 'submitted', cancelled_by = NULL, cancelled_at = NULL WHERE org_id = $1 AND po_id = $2", [ada.orgId, poA]);
    const replayed = await retryElicit(ada, "cancel_purchase_order", { poId: poA }, { requestState: stateA, inputResponses: acceptAnswer(String(poA)) });
    expect(replayed.isError).toBe(true);
    expect(replayed.content[0].text).toMatch(/already used/i);
  });
});

describe("confirmation refusals on the fallback and capability detection", () => {
  it("refuses missing token, changed arguments, expired, replayed, another user, another company, cross-mode and wrong word on the fallback", async () => {
    const poA = await createSubmittedPo(colleague);
    const poB = await createSubmittedPo(colleague);
    await sql("INSERT INTO purchase_orders (org_id, po_id, supplier_id, location_id, status, submitted_by) VALUES ($1, $2, 1, 1, 'submitted', 'seed') ON CONFLICT DO NOTHING", [ben.orgId, poA]);

    const first = await callTool(ada, "cancel_purchase_order", { poId: poA }, modern, 1, {});
    expect(first.isError).not.toBe(true);
    expect(first.structuredContent).toMatchObject({ confirmationRequired: true });
    const tokenA = first.structuredContent.confirmationToken as string;
    expect(expectedConfirmationText(first.structuredContent.prompt)).toBe(String(poA));

    expect((await callTool(ada, "cancel_purchase_order", { poId: poA, confirmationText: String(poA) })).content[0].text).toMatch(/missing confirmationToken/i);
    expect((await callTool(ada, "cancel_purchase_order", { poId: poB, confirmationToken: tokenA, confirmationText: String(poB) })).content[0].text).toMatch(/invalid, expired, or does not match/i);
    expect((await callTool(colleague, "cancel_purchase_order", { poId: poA, confirmationToken: tokenA, confirmationText: String(poA) })).content[0].text).toMatch(/invalid, expired, or does not match/i);
    expect((await callTool(ben, "cancel_purchase_order", { poId: poA, confirmationToken: tokenA, confirmationText: String(poA) })).content[0].text).toMatch(/invalid, expired, or does not match/i);
    expect((await callTool(ada, "cancel_purchase_order", { poId: poA, confirmationToken: tokenA, confirmationText: "wrong" })).content[0].text).toContain(String(poA));

    // Expired after 5 minutes.
    const expFirst = await callTool(ada, "cancel_purchase_order", { poId: poA });
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now + (confirmationTtlSeconds + 5) * 1000);
    const expired = await callTool(ada, "cancel_purchase_order", {
      poId: poA,
      confirmationToken: expFirst.structuredContent.confirmationToken,
      confirmationText: String(poA),
    });
    vi.restoreAllMocks();
    expect(expired.isError).toBe(true);

    // Cross-mode replay (fallback token in elicitation requestState) is refused.
    const crossMode = await retryElicit(ada, "cancel_purchase_order", { poId: poA }, { requestState: tokenA, inputResponses: acceptAnswer(String(poA)) });
    expect(crossMode.isError).toBe(true);

    // Valid fallback succeeds once, then replay is refused.
    const valid = await callTool(ada, "cancel_purchase_order", { poId: poA, confirmationToken: tokenA, confirmationText: String(poA) });
    expect(valid.isError).not.toBe(true);
    await sql("UPDATE purchase_orders SET status = 'submitted', cancelled_by = NULL, cancelled_at = NULL WHERE org_id = $1 AND po_id = $2", [ada.orgId, poA]);
    const replayed = await callTool(ada, "cancel_purchase_order", { poId: poA, confirmationToken: tokenA, confirmationText: String(poA) });
    expect(replayed.isError).toBe(true);
    expect(replayed.content[0].text).toMatch(/already used/i);
  });

  it("spends the confirmation before acting and decides elicitation vs fallback on both protocol versions", async () => {
    // Business error after spend consumes the token so it cannot be replayed.
    const rmFirst = await callTool(ada, "remove_member", { email: "nobody@example.com" });
    const rmToken = rmFirst.structuredContent.confirmationToken as string;
    const rmFailed = await callTool(ada, "remove_member", { email: "nobody@example.com", confirmationToken: rmToken, confirmationText: "nobody@example.com" });
    expect(rmFailed.isError).toBe(true);
    expect(rmFailed.content[0].text).toMatch(/start again/i);
    const rmReplay = await callTool(ada, "remove_member", { email: "nobody@example.com", confirmationToken: rmToken, confirmationText: "nobody@example.com" });
    expect(rmReplay.isError).toBe(true);
    expect(rmReplay.content[0].text).toMatch(/already used/i);

    // Capability detection on modern (bare elicitation: {} -> elicit; url-only -> fallback) and legacy.
    expect((await rpc(ada, "tools/call", { name: "clear_po_draft", arguments: {} }, modern, 1, { elicitation: {} })).result.resultType).toBe("input_required");
    expect((await callTool(ada, "clear_po_draft", {}, modern, 2, { elicitation: { url: {} } })).structuredContent?.confirmationRequired).toBe(true);
    expect((await callTool(ada, "clear_po_draft", {}, legacy, 3)).structuredContent?.confirmationRequired).toBe(true);

    // Connected transport initialize capabilities drive elicitation vs fallback.
    const tenant: Tenant = { ...ada, role: "manager" };
    for (const [withForm, expectedMode] of [[true, "elicit"], [false, "fallback"]] as const) {
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      const server = createServer(env, tenant);
      const client = new Client({ name: "legacy-test", version: "1.0.0" }, { capabilities: withForm ? { elicitation: { form: {} } } : {} });
      let elicited = false;
      if (withForm) {
        client.setRequestHandler("elicitation/create", async () => {
          elicited = true;
          return { action: "accept" as const, content: { confirmation: "clear" } };
        });
      }
      await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
      const result = await client.callTool({ name: "clear_po_draft", arguments: {} }) as ToolResult;
      await Promise.all([client.close(), server.close()]);
      if (expectedMode === "elicit") {
        expect(elicited).toBe(true);
        expect(result.structuredContent).toEqual({ cleared: false });
      } else {
        expect(elicited).toBe(false);
        expect(result.structuredContent?.confirmationRequired).toBe(true);
      }
    }
  });

  it("requires confirmation on all four guarded tools (approve_purchase_order, cancel_purchase_order, clear_po_draft, remove_member)", async () => {
    const poId = await createSubmittedPo(colleague);
    const toolsToCheck: [string, Record<string, unknown>, string][] = [
      ["approve_purchase_order", { poId }, String(poId)],
      ["cancel_purchase_order", { poId }, String(poId)],
      ["clear_po_draft", {}, "clear"],
      ["remove_member", { email: "colleague@example.com" }, "colleague@example.com"],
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
