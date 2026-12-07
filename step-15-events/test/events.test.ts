import { createMcpHandler } from "agents/mcp/server";
import { createExecutionContext, createMessageBatch, getQueueResult, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { copyDemo } from "../scripts/copy-demo";
import { setTier } from "../scripts/set-tier";
import { callbackEndpointErrorCode, decodeWebhookSecret, verifyWebhookSignature } from "../src/delivery";
import { decodeEventCursor, encodeEventCursor, eventRetentionMs, eventsDlqName, eventsQueueName, maxReplayEvents } from "../src/events";
import type { EventQueueMessage } from "../src/events";
import { importQueueName } from "../src/imports";
import type { ImportMessage } from "../src/imports";
import worker from "../src/index";
import { createServer } from "../src/server";
import { deriveSubscriptionId, eventSubscriptionsFor, maxSubscriptionsPerUser, minSubscriptionTtlMs, verificationCacheTtlMs } from "../src/subscriptions";
import { resolveTenant } from "../src/tenant";
import { userStateFor, writeRateLimit } from "../src/user-state";
import { postWebhook, validateWebhookUrl } from "../src/webhook-url";
import { callTool, legacy, mcpRequest, modern, readRpc, rpc } from "./mcp-http";
import type { RpcReply, ToolResult } from "./mcp-http";
import { connect } from "./oauth";
import type { Person } from "./oauth";
import { enterpriseUrls, sql, urls } from "./sql";

let ada: Person; // Shared-tier admin.
let ben: Person; // Another shared-tier company.
let eve: Person; // Enterprise-tier admin.
let member: Person; // Non-admin member in Ada's company.

const makeSecret = (byteLength = 32, fill = 7) =>
  `whsec_${btoa(String.fromCharCode(...Uint8Array.from({ length: byteLength }, (_, i) => (fill + i) & 0xff)))}`;

const join = (orgId: string, userId: string, role: string) => env.AUTH_DB
  .prepare("INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)")
  .bind(crypto.randomUUID(), orgId, userId, role, new Date().toISOString()).run();
const leave = (orgId: string, userId: string) => env.AUTH_DB
  .prepare("DELETE FROM member WHERE organizationId = ? AND userId = ?")
  .bind(orgId, userId).run();

type RecordedWebhook = { url: string; method: string; redirect?: string; headers: Headers; body: string };
type NetworkMock = {
  calls: RecordedWebhook[];
  dohQueries: string[];
  dns: Record<string, { A?: string[]; AAAA?: string[]; status?: number }>;
  onPost?: (req: RecordedWebhook) => Promise<Response> | Response;
};

function mockNetwork(options: { dns?: NetworkMock["dns"]; onPost?: NetworkMock["onPost"] } = {}): NetworkMock {
  const state: NetworkMock = { calls: [], dohQueries: [], dns: { ...(options.dns ?? {}) }, onPost: options.onPost };
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const parsed = new URL(url);
    if (parsed.origin === "https://cloudflare-dns.com" && parsed.pathname === "/dns-query") {
      const name = parsed.searchParams.get("name") ?? "";
      const type = parsed.searchParams.get("type") ?? "A";
      state.dohQueries.push(`${type}:${name}`);
      const custom = state.dns[name];
      if (custom?.status && custom.status !== 200) return new Response("error", { status: custom.status });
      const ips = custom ? (type === "A" ? custom.A ?? [] : custom.AAAA ?? []) : (type === "A" ? ["93.184.216.34"] : []);
      const typeNum = type === "A" ? 1 : 28;
      return Response.json({ Status: 0, Answer: ips.map((data) => ({ name, type: typeNum, data })) });
    }
    const headers = new Headers(init?.headers);
    const body = typeof init?.body === "string" ? init.body : "";
    const rec: RecordedWebhook = { url, method: init?.method ?? "GET", redirect: init?.redirect, headers, body };
    state.calls.push(rec);
    if (state.onPost) return state.onPost(rec);
    const json = JSON.parse(body) as Record<string, unknown>;
    if (json.type === "verification") return Response.json({ challenge: json.challenge });
    return new Response("ok", { status: 200 });
  });
  return state;
}

function captureEventsQueue(options: { failSend?: boolean } = {}) {
  const sent: EventQueueMessage[] = [];
  const EVENTS = {
    send: async (body: EventQueueMessage) => {
      if (options.failSend) throw new Error("queue down");
      sent.push(body);
    },
    sendBatch: async (items: Iterable<{ body: EventQueueMessage }>) => {
      if (options.failSend) throw new Error("queue down");
      for (const item of items) sent.push(item.body);
    },
  } as unknown as Queue<EventQueueMessage>;
  return { sent, EVENTS };
}

async function runWithEnv<T = RpcReply>(
  person: Person,
  customEnv: Env,
  method: string,
  params: Record<string, unknown> = {},
  version = modern,
): Promise<T> {
  const tenant = (await resolveTenant(env, person))!;
  const response = await createMcpHandler(() => createServer(customEnv, tenant), { route: "/mcp" })
    .fetch(mcpRequest(person, method, params, version));
  return readRpc<T>(response);
}

async function deliverQueue(queueName: string, messages: unknown[], targetEnv: Env = env, attempts = 1) {
  const retryDelays: (number | undefined)[] = [];
  const batch = createMessageBatch(queueName, messages.map((body, i) => ({
    id: `msg-${i + 1}`,
    timestamp: new Date(),
    attempts,
    body,
  })));
  for (const msg of batch.messages) {
    const origRetry = msg.retry.bind(msg);
    msg.retry = (options?: QueueRetryOptions) => {
      retryDelays.push(options?.delaySeconds);
      origRetry(options);
    };
  }
  const ctx = createExecutionContext();
  await worker.queue(batch, targetEnv);
  const result = await getQueueResult(batch, ctx);
  return { ...result, retryDelays };
}

async function resetRateLimit(...people: Person[]) {
  for (const person of people) {
    await runInDurableObject(userStateFor(env, person), (_, state) => {
      const hasTable = [...state.storage.sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'write_calls'")].length > 0;
      if (hasTable) state.storage.sql.exec("DELETE FROM write_calls");
    });
  }
}

async function resetSubscriptions(...orgIds: string[]) {
  for (const orgId of orgIds) {
    await runInDurableObject(eventSubscriptionsFor(env, { orgId }), async (instance, state) => {
      instance.now = () => Date.now();
      await state.storage.deleteAlarm();
      await state.storage.deleteAll();
    });
  }
}

async function clearOutbox(orgId: string, url = urls.admin) {
  await sql("DELETE FROM event_outbox WHERE org_id = $1", [orgId], url);
  await sql("DELETE FROM sales_threshold_events WHERE org_id = $1", [orgId], url);
}

beforeAll(async () => {
  [ada, ben, eve] = [await connect("Ada"), await connect("Ben"), await connect("Eve")];
  const rawMember = await connect("Member");
  await join(ada.orgId, rawMember.userId, "member");
  member = await connect("Member", { browser: rawMember.browser, orgId: ada.orgId });

  await setTier(urls.owner, eve.orgId, "HYPERDRIVE_ENTERPRISE");
  await copyDemo(urls.owner, ada.orgId);
  await copyDemo(urls.owner, ben.orgId);
  await copyDemo(enterpriseUrls.owner, eve.orgId);
});

beforeEach(async () => {
  await resetRateLimit(ada, ben, eve, member);
  await resetSubscriptions(ada.orgId, ben.orgId, eve.orgId);
  await clearOutbox(ada.orgId, urls.admin);
  await clearOutbox(ben.orgId, urls.admin);
  await clearOutbox(eve.orgId, enterpriseUrls.admin);
  await sql("DELETE FROM company_settings WHERE org_id = $1", [ada.orgId], urls.admin);
});

afterEach(() => {
  vi.restoreAllMocks();
});

it("commits or rolls back orders and events together across create_order, submit_draft and bulk imports", async () => {
  const { EVENTS, sent } = captureEventsQueue();
  const customEnv = { ...env, EVENTS };

  // 1) create_order succeeds -> emits order.created with only orderId, total, customerName.
  const created = (await runWithEnv<{ result: ToolResult }>(ada, customEnv, "tools/call", {
    name: "create_order",
    arguments: { customerId: 1, items: [{ productId: 1, quantity: 2 }] },
  })).result;
  expect(created.isError).not.toBe(true);
  const { order } = created.structuredContent;
  expect(sent.some((m) => m.kind === "publish" && m.envelope.orgId === ada.orgId)).toBe(true);

  const [outboxRow] = await sql("SELECT event_id, name, data FROM event_outbox WHERE org_id = $1 ORDER BY position ASC LIMIT 1", [ada.orgId]);
  expect(outboxRow.name).toBe("order.created");
  expect(outboxRow.data).toEqual({ orderId: order.orderId, total: order.total, customerName: order.customer });
  expect(Object.keys(outboxRow.data).sort()).toEqual(["customerName", "orderId", "total"]);

  // 2) Failed create_order rolls back -> writes ZERO outbox rows.
  const countBefore = (await sql("SELECT count(*)::integer AS n FROM event_outbox WHERE org_id = $1", [ada.orgId]))[0].n;
  const bad = (await runWithEnv<{ result: ToolResult }>(ada, customEnv, "tools/call", {
    name: "create_order",
    arguments: { customerId: 1, items: [{ productId: 1, quantity: 1 }, { productId: 999, quantity: 1 }] },
  })).result;
  expect(bad.isError).toBe(true);
  expect((await sql("SELECT count(*)::integer AS n FROM event_outbox WHERE org_id = $1", [ada.orgId]))[0].n).toBe(countBefore);

  // 3) submit_draft emits order.created once.
  await callTool(ada, "add_to_draft", { customerId: 1, items: [{ productId: 2, quantity: 1 }] });
  const submitted = (await runWithEnv<{ result: ToolResult }>(ada, customEnv, "tools/call", {
    name: "submit_draft",
    arguments: {},
  })).result;
  expect(submitted.isError).not.toBe(true);
  const draftOrder = submitted.structuredContent.order;
  const rowsAfterDraft = await sql("SELECT data FROM event_outbox WHERE org_id = $1 AND name = 'order.created' ORDER BY position DESC LIMIT 1", [ada.orgId]);
  expect(rowsAfterDraft[0].data).toEqual({ orderId: draftOrder.orderId, total: draftOrder.total, customerName: draftOrder.customer });

  // 4) Bulk import emits for valid row and rolls back savepoint for missing-product row (no orphan event).
  const importId = crypto.randomUUID();
  await sql("INSERT INTO imports (org_id, import_id, user_id, total_rows, status) VALUES ($1, $2, $3, 2, 'running')", [ada.orgId, importId, ada.userId]);
  const importMsg: ImportMessage = {
    envelope: { orgId: ada.orgId, userId: ada.userId, requestId: crypto.randomUUID() },
    importId,
    rows: [
      { rowNumber: 1, fields: ["1", "1", "1", "2027-01-10"] },
      { rowNumber: 2, fields: ["1", "999", "1", "2027-01-10"] },
    ],
  };
  const beforeImport = (await sql("SELECT count(*)::integer AS n FROM event_outbox WHERE org_id = $1 AND name = 'order.created'", [ada.orgId]))[0].n;
  await deliverQueue(importQueueName, [importMsg], customEnv);
  const afterImport = (await sql("SELECT count(*)::integer AS n FROM event_outbox WHERE org_id = $1 AND name = 'order.created'", [ada.orgId]))[0].n;
  expect(afterImport).toBe(beforeImport + 1);
});

it("emits sales.threshold_reached exactly once under simultaneous orders and again if threshold is raised", async () => {
  const { EVENTS } = captureEventsQueue();
  const customEnv = { ...env, EVENTS };
  // Use a fresh threshold on a clean current month: find current product price and set threshold to 3x a single order.
  const { products } = (await callTool(ada, "list_catalog")).structuredContent;
  const product = products[0] as { id: number; price: number };
  // Remove any orders in the current month first so we control the exact sum.
  const currentMonth = new Date().toISOString().slice(0, 7);
  await sql(`DELETE FROM orders WHERE org_id = $1 AND to_char(order_date, 'YYYY-MM') = $2`, [ada.orgId, currentMonth]);
  const lowThreshold = Math.round(product.price * 3 * 100) / 100;
  await callTool(ada, "update_company_settings", { salesThreshold: lowThreshold });

  // Fire 6 simultaneous orders of quantity 1 each (total = 6x price >= 3x threshold).
  const results = await Promise.all(Array.from({ length: 6 }, () =>
    runWithEnv<{ result: ToolResult }>(ada, customEnv, "tools/call", {
      name: "create_order",
      arguments: { customerId: 1, items: [{ productId: product.id, quantity: 1 }] },
    })));
  for (const { result } of results) expect(result.isError).not.toBe(true);

  const thresholdEvents = await sql(
    "SELECT data FROM event_outbox WHERE org_id = $1 AND name = 'sales.threshold_reached' ORDER BY position ASC",
    [ada.orgId],
  );
  expect(thresholdEvents).toHaveLength(1);
  expect(thresholdEvents[0].data).toMatchObject({ month: currentMonth, threshold: lowThreshold });
  expect(thresholdEvents[0].data.total).toBeGreaterThanOrEqual(lowThreshold);

  // Another order in the same month does not emit a second event for the same threshold.
  await runWithEnv(ada, customEnv, "tools/call", {
    name: "create_order",
    arguments: { customerId: 1, items: [{ productId: product.id, quantity: 1 }] },
  });
  expect(await sql("SELECT count(*)::integer AS n FROM event_outbox WHERE org_id = $1 AND name = 'sales.threshold_reached'", [ada.orgId])).toEqual([{ n: 1 }]);

  // Raising the threshold to a new value and crossing it emits once for the new threshold.
  const higherThreshold = Math.round(product.price * 8 * 100) / 100;
  await callTool(ada, "update_company_settings", { salesThreshold: higherThreshold });
  await runWithEnv(ada, customEnv, "tools/call", {
    name: "create_order",
    arguments: { customerId: 1, items: [{ productId: product.id, quantity: 2 }] },
  });
  const afterRaise = await sql(
    "SELECT data FROM event_outbox WHERE org_id = $1 AND name = 'sales.threshold_reached' ORDER BY position ASC",
    [ada.orgId],
  );
  expect(afterRaise).toHaveLength(2);
  expect(afterRaise[1].data).toMatchObject({ month: currentMonth, threshold: higherThreshold });
});

it("lists events on both 2026-07-28 and 2025-11-25 and handles every cursor edge on events/poll", async () => {
  for (const version of [modern, legacy]) {
    const listed = await rpc(ada, "events/list", {}, version);
    expect(listed.error).toBeUndefined();
    expect(listed.result.events.map((e: { name: string }) => e.name)).toEqual(["order.created", "sales.threshold_reached"]);
    expect(listed.result.events[0].delivery).toEqual(["poll", "webhook"]);
    if (version === modern) expect(listed.result.resultType).toBe("complete");
    else expect(listed.result.resultType).toBeUndefined();
  }

  // Unknown event -> -32023; invalid args -> -32602; malformed cursor -> -32602.
  expect((await rpc(ada, "events/poll", { name: "nope.event", cursor: null })).error?.code).toBe(-32023);
  expect((await rpc(ada, "events/poll", { name: "order.created", arguments: { extra: 1 }, cursor: null })).error?.code).toBe(-32602);
  expect((await rpc(ada, "events/poll", { name: "order.created", cursor: "not-a-cursor" })).error?.code).toBe(-32602);

  // Seed 3 historical events before initial null poll.
  const { EVENTS } = captureEventsQueue();
  const customEnv = { ...env, EVENTS };
  await runWithEnv(ada, customEnv, "tools/call", { name: "create_order", arguments: { customerId: 1, items: [{ productId: 1, quantity: 1 }] } });

  // Null / absent cursor starts from now (no history) and ignores maxAgeMs.
  const bootstrap = await rpc(ada, "events/poll", { name: "order.created", cursor: null, maxAgeMs: 60_000 });
  expect(bootstrap.result).toMatchObject({ events: [], truncated: false, hasMore: false, nextPollMs: 30_000 });
  expect(bootstrap.result.cursor).toMatch(/^v1:\d+:\d+$/);
  const absent = await rpc(ada, "events/poll", { name: "order.created" });
  expect(absent.result.events).toEqual([]);

  // Create 3 new orders after bootstrap and paginate with maxEvents: 2 -> hasMore true, then false.
  for (let i = 0; i < 3; i++) {
    await runWithEnv(ada, customEnv, "tools/call", { name: "create_order", arguments: { customerId: 1, items: [{ productId: 1, quantity: 1 }] } });
  }
  const page1 = await rpc(ada, "events/poll", { name: "order.created", cursor: bootstrap.result.cursor, maxEvents: 2 });
  expect(page1.result.events).toHaveLength(2);
  expect(page1.result.hasMore).toBe(true);
  expect(page1.result.truncated).toBe(false);
  expect(page1.result.events[0].cursor).toBeUndefined(); // Poll puts cursor at response level only.

  const page2 = await rpc(ada, "events/poll", { name: "order.created", cursor: page1.result.cursor, maxEvents: 2 });
  expect(page2.result.events).toHaveLength(1);
  expect(page2.result.hasMore).toBe(false);
  expect(page2.result.truncated).toBe(false);

  // Quiet poll returns empty events, truncated false, fresh cursor.
  const quiet = await rpc(ada, "events/poll", { name: "order.created", cursor: page2.result.cursor });
  expect(quiet.result).toMatchObject({ events: [], truncated: false, hasMore: false });

  // maxAgeMs skips older events and sets truncated: true.
  const allRows = await sql("SELECT position FROM event_outbox WHERE org_id = $1 AND name = 'order.created' ORDER BY position ASC", [ada.orgId]);
  await sql("UPDATE event_outbox SET created_at = now() - interval '10 minutes' WHERE org_id = $1 AND position = $2", [ada.orgId, allRows[0].position]);
  await sql("UPDATE event_outbox SET created_at = now() - interval '35 days' WHERE org_id = $1 AND position = $2", [ada.orgId, allRows[1].position]);

  const oldCursor = encodeEventCursor(0, Date.now() - 20 * 60_000);
  const bounded = await rpc(ada, "events/poll", { name: "order.created", cursor: oldCursor, maxAgeMs: 5 * 60_000 });
  expect(bounded.result.truncated).toBe(true);
  expect(bounded.result.events).toHaveLength(2); // Skipped both the 10-minute-old and 35-day-old events.

  // Past 30-day retention window -> truncated: true and >30d event omitted.
  const expiredCursor = encodeEventCursor(0, Date.now() - eventRetentionMs - 60_000);
  const retained = await rpc(ada, "events/poll", { name: "order.created", cursor: expiredCursor });
  expect(retained.result.truncated).toBe(true);
  expect(retained.result.events).toHaveLength(3); // Only the 3 within 30 days.

  // Future cursor (position ahead of head) -> resets with truncated: true.
  const future = await rpc(ada, "events/poll", { name: "order.created", cursor: encodeEventCursor(999_999, Date.now()) });
  expect(future.result).toMatchObject({ events: [], truncated: true, hasMore: false });
});

it("handles webhook subscribe, verification, signing, rotation, TTL, per-user cap, delivery, retries and unsubscribe", async () => {
  const net = mockNetwork();
  const secret1 = makeSecret(32, 11);
  const secret2 = makeSecret(48, 29);
  const url = "https://hooks.example.com/events";

  // Secret validation: must be whsec_ + base64 of 24..64 bytes.
  for (const badSecret of ["plain_secret", "whsec_not-base64!", makeSecret(23), makeSecret(65)]) {
    expect(decodeWebhookSecret(badSecret), badSecret).toBeNull();
    const bad = await rpc(ada, "events/subscribe", {
      name: "order.created",
      delivery: { mode: "webhook", url, secret: badSecret },
    });
    expect(bad.error?.code, badSecret).toBe(-32602);
  }
  // Unsupported delivery mode -> -32026.
  expect((await rpc(ada, "events/subscribe", {
    name: "order.created",
    delivery: { mode: "push", url, secret: secret1 },
  })).error?.code).toBe(-32026);

  // Subscribe works on legacy 2025-11-25 too, sends signed verification challenge, caches verification.
  const sub = await rpc(ada, "events/subscribe", {
    name: "order.created",
    delivery: { mode: "webhook", url, secret: secret1 },
    ttlMs: 10_000, // Clamped up to minSubscriptionTtlMs (60s).
  }, legacy);
  expect(sub.error).toBeUndefined();
  expect(sub.result.id).toMatch(/^sub_[0-9a-f]{16}$/);
  const grantedMs = Date.parse(sub.result.refreshBefore) - Date.now();
  expect(grantedMs).toBeGreaterThanOrEqual(minSubscriptionTtlMs - 5_000);

  // Verify the verification POST itself was signed properly with Standard Webhooks headers.
  expect(net.calls).toHaveLength(1);
  const verifyCall = net.calls[0];
  expect(verifyCall.redirect).toBe("manual");
  expect(verifyCall.headers.get("content-type")).toBe("application/json");
  expect(verifyCall.headers.get("x-mcp-subscription-id")).toBe(sub.result.id);
  expect(await verifyWebhookSignature(
    secret1,
    verifyCall.headers.get("webhook-id")!,
    Number(verifyCall.headers.get("webhook-timestamp")),
    verifyCall.body,
    verifyCall.headers.get("webhook-signature")!,
  )).toBe(true);

  // Refresh rotates secret without re-sending verification, supports ttlMs: null (no expiry), returns deliveryStatus.
  const refreshed = await rpc(ada, "events/subscribe", {
    name: "order.created",
    delivery: { mode: "webhook", url, secret: secret2 },
    ttlMs: null,
  }, modern);
  expect(refreshed.result.id).toBe(sub.result.id);
  expect(refreshed.result.refreshBefore).toBeNull();
  expect(refreshed.result.deliveryStatus).toEqual({ active: true, lastDeliveryAt: null, lastError: null });
  expect(net.calls).toHaveLength(1); // Verification cached!

  // Create order -> publish -> fans out to separate deliver message -> signed with BOTH new and rotated secrets.
  const { EVENTS, sent } = captureEventsQueue();
  const customEnv = { ...env, EVENTS };
  await runWithEnv(ada, customEnv, "tools/call", {
    name: "create_order",
    arguments: { customerId: 1, items: [{ productId: 1, quantity: 1 }] },
  });
  const publishMsgs = sent.splice(0);
  expect(publishMsgs.every((m) => m.kind === "publish")).toBe(true);

  await deliverQueue(eventsQueueName, publishMsgs, customEnv);
  const deliverMsgs = sent.splice(0);
  expect(deliverMsgs).toHaveLength(1);
  expect(deliverMsgs[0].kind).toBe("deliver");

  // Duplicate publish after sent_at is ignored and creates no second deliver message.
  await deliverQueue(eventsQueueName, publishMsgs, customEnv);
  expect(sent).toHaveLength(0);

  // First two deliveries fail with 503 -> retried with exponential backoff; third attempt succeeds with SAME eventId.
  let failuresLeft = 2;
  net.onPost = () => {
    if (failuresLeft-- > 0) return new Response("busy", { status: 503 });
    return new Response("ok", { status: 200 });
  };
  const attempt1 = await deliverQueue(eventsQueueName, deliverMsgs, customEnv, 1);
  expect(attempt1.retryMessages.map(({ msgId }) => msgId)).toEqual(["msg-1"]);
  expect(attempt1.retryDelays).toEqual([5]);
  const firstPost = net.calls.at(-1)!;

  const attempt2 = await deliverQueue(eventsQueueName, deliverMsgs, customEnv, 2);
  expect(attempt2.retryMessages.map(({ msgId }) => msgId)).toEqual(["msg-1"]);
  expect(attempt2.retryDelays).toEqual([10]);

  const attempt3 = await deliverQueue(eventsQueueName, deliverMsgs, customEnv, 3);
  expect(attempt3.explicitAcks).toEqual(["msg-1"]);
  expect(attempt3.retryMessages).toHaveLength(0);
  const secondPost = net.calls.at(-1)!;

  expect(secondPost.headers.get("webhook-id")).toBe(firstPost.headers.get("webhook-id"));
  const deliveredPayload = JSON.parse(secondPost.body);
  expect(secondPost.headers.get("webhook-id")).toBe(deliveredPayload.eventId);
  expect(deliveredPayload.name).toBe("order.created");
  expect(deliveredPayload.cursor).toMatch(/^v1:\d+:\d+$/);
  // Verifies under BOTH new secret (secret2) and rotated previous secret (secret1) during grace window.
  for (const s of [secret1, secret2]) {
    expect(await verifyWebhookSignature(
      s,
      secondPost.headers.get("webhook-id")!,
      Number(secondPost.headers.get("webhook-timestamp")),
      secondPost.body,
      secondPost.headers.get("webhook-signature")!,
    )).toBe(true);
  }
  expect(await verifyWebhookSignature(
    makeSecret(32, 99),
    secondPost.headers.get("webhook-id")!,
    Number(secondPost.headers.get("webhook-timestamp")),
    secondPost.body,
    secondPost.headers.get("webhook-signature")!,
  )).toBe(false);

  // Duplicate deliver message after 2xx ack is NOT resent.
  const postsBeforeDup = net.calls.length;
  const dup = await deliverQueue(eventsQueueName, deliverMsgs, customEnv);
  expect(dup.explicitAcks).toEqual(["msg-1"]);
  expect(net.calls.length).toBe(postsBeforeDup);

  // 410 and 413 are NEVER retried.
  for (const status of [410, 413]) {
    net.onPost = () => new Response("rejected", { status });
    const oneShot: EventQueueMessage = {
      ...(deliverMsgs[0] as Extract<EventQueueMessage, { kind: "deliver" }>),
      eventId: `evt_nonretry_${status}`,
      position: status,
    };
    const res = await deliverQueue(eventsQueueName, [oneShot], customEnv);
    expect(res.explicitAcks, String(status)).toEqual(["msg-1"]);
    expect(res.retryMessages, String(status)).toEqual([]);
  }

  // Per-person cap of 10 subscriptions; 11th returns -32025 ResourceExhausted.
  net.onPost = undefined;
  for (let i = 1; i < maxSubscriptionsPerUser; i++) {
    const ok = await rpc(ada, "events/subscribe", {
      name: "order.created",
      delivery: { mode: "webhook", url: `https://hooks.example.com/sub-${i}`, secret: secret1 },
    });
    expect(ok.error, `sub ${i}`).toBeUndefined();
  }
  const eleventh = await rpc(ada, "events/subscribe", {
    name: "order.created",
    delivery: { mode: "webhook", url: "https://hooks.example.com/sub-overflow", secret: secret1 },
  });
  expect(eleventh.error?.code).toBe(-32025);
  expect(eleventh.error?.data).toEqual({ limit: "subscriptions", max: maxSubscriptionsPerUser });

  // Member in the same company cannot unsubscribe Ada's subscription (-32023); Ada can.
  expect((await rpc(member, "events/unsubscribe", { name: "order.created", delivery: { url } })).error?.code).toBe(-32023);
  expect((await rpc(ada, "events/unsubscribe", { name: "order.created", delivery: { url } })).error).toBeUndefined();
  expect((await rpc(ada, "events/unsubscribe", { name: "order.created", delivery: { url } })).error?.code).toBe(-32023);
});

it("returns -32015 on verification challenge failure or timeout, stops delivery to removed members, and isolates companies", async () => {
  const secret = makeSecret();

  // 1) Wrong challenge -> -32015 challenge_failed.
  const net = mockNetwork({ onPost: () => Response.json({ challenge: "wrong" }) });
  const badChallenge = await rpc(ada, "events/subscribe", {
    name: "order.created",
    delivery: { mode: "webhook", url: "https://bad.example.com/hook", secret },
  });
  expect(badChallenge.error?.code).toBe(callbackEndpointErrorCode);
  expect(badChallenge.error?.data).toEqual({ reason: "challenge_failed" });

  // 2) Timeout -> -32015 timeout.
  net.onPost = () => { throw new DOMException("timed out", "TimeoutError"); };
  const timedOut = await rpc(ada, "events/subscribe", {
    name: "order.created",
    delivery: { mode: "webhook", url: "https://slow.example.com/hook", secret },
  });
  expect(timedOut.error?.code).toBe(callbackEndpointErrorCode);
  expect(timedOut.error?.data).toEqual({ reason: "timeout" });

  // 3) Subscribe Ada, Ben, and a temporary member (Sam) in Ada's company.
  net.onPost = undefined;
  const rawSam = await connect("Sam");
  await join(ada.orgId, rawSam.userId, "member");
  const sam = await connect("Sam", { browser: rawSam.browser, orgId: ada.orgId });

  await rpc(ada, "events/subscribe", { name: "order.created", delivery: { mode: "webhook", url: "https://ada.example.com/hook", secret } });
  await rpc(sam, "events/subscribe", { name: "order.created", delivery: { mode: "webhook", url: "https://sam.example.com/hook", secret } });
  await rpc(ben, "events/subscribe", { name: "order.created", delivery: { mode: "webhook", url: "https://ben.example.com/hook", secret } });

  // Remove Sam from Ada's company; Sam's endpoint even rejects `terminated` with 400 (like ChatGPT).
  await leave(ada.orgId, sam.userId);
  net.calls.length = 0;
  net.onPost = (req) => {
    if (req.url === "https://sam.example.com/hook") return new Response("unsupported control message", { status: 400 });
    return new Response("ok", { status: 200 });
  };

  const { EVENTS, sent } = captureEventsQueue();
  const customEnv = { ...env, EVENTS };
  await runWithEnv(ada, customEnv, "tools/call", {
    name: "create_order",
    arguments: { customerId: 1, items: [{ productId: 1, quantity: 1 }] },
  });
  const pub = sent.splice(0);
  await deliverQueue(eventsQueueName, pub, customEnv);
  const del = sent.splice(0);
  // Only Ada gets a deliver message (Ben is another company; Sam was removed).
  expect(del).toHaveLength(1);
  expect(del[0].envelope).toMatchObject({ orgId: ada.orgId, userId: ada.userId });

  await deliverQueue(eventsQueueName, del, customEnv);
  const eventDeliveries = net.calls.filter((c) => !JSON.parse(c.body).type);
  expect(eventDeliveries.map((c) => c.url)).toEqual(["https://ada.example.com/hook"]);
  expect(net.calls.some((c) => c.url === "https://ben.example.com/hook")).toBe(false);

  // Ben also sees none of Ada's events via poll or list_recent_events.
  const benPoll = await rpc(ben, "events/poll", { name: "order.created", cursor: encodeEventCursor(0, Date.now()) });
  expect(benPoll.result.events).toEqual([]);
  const benTool = await callTool(ben, "list_recent_events", {});
  expect(benTool.structuredContent.events).toEqual([]);
});

it("sends nothing to a member removed after the event was queued, and lets nobody end another person's subscription", async () => {
  const net = mockNetwork();
  const rawSam = await connect("Sam");
  await join(ada.orgId, rawSam.userId, "member");
  const sam = await connect("Sam", { browser: rawSam.browser, orgId: ada.orgId });
  const { result } = await rpc(sam, "events/subscribe", {
    name: "order.created", delivery: { mode: "webhook", url: "https://sam.example.com/hook", secret: makeSecret() },
  });
  expect(await eventSubscriptionsFor(env, ada).unsubscribe(result.id, ada.userId)).toBe(false);

  const { EVENTS, sent } = captureEventsQueue();
  const customEnv = { ...env, EVENTS };
  await runWithEnv(ada, customEnv, "tools/call", {
    name: "create_order", arguments: { customerId: 1, items: [{ productId: 1, quantity: 1 }] },
  });
  await deliverQueue(eventsQueueName, sent.splice(0), customEnv);
  const deliveries = sent.splice(0);
  expect(deliveries.map(({ envelope }) => envelope.userId)).toEqual([sam.userId]);

  await leave(ada.orgId, sam.userId);
  net.calls.length = 0;
  await deliverQueue(eventsQueueName, deliveries, customEnv);
  expect(net.calls.filter(({ body }) => !JSON.parse(body).type)).toEqual([]);
});

it("recovers failed queue sends via the cron handler across both shared and enterprise databases", async () => {
  mockNetwork();
  const secret = makeSecret();
  await rpc(ada, "events/subscribe", { name: "order.created", delivery: { mode: "webhook", url: "https://ada.example.com/hook", secret } });
  await rpc(eve, "events/subscribe", { name: "order.created", delivery: { mode: "webhook", url: "https://eve.example.com/hook", secret } });

  // Simulate queue outage during create_order for both Ada (shared DB) and Eve (enterprise DB).
  vi.spyOn(console, "error").mockImplementation(() => {});
  const broken = captureEventsQueue({ failSend: true });
  const adaOrder = (await runWithEnv<{ result: ToolResult }>(ada, { ...env, EVENTS: broken.EVENTS }, "tools/call", {
    name: "create_order",
    arguments: { customerId: 1, items: [{ productId: 1, quantity: 1 }] },
  })).result;
  const eveOrder = (await runWithEnv<{ result: ToolResult }>(eve, { ...env, EVENTS: broken.EVENTS }, "tools/call", {
    name: "create_order",
    arguments: { customerId: 1, items: [{ productId: 1, quantity: 1 }] },
  })).result;
  expect(adaOrder.isError).not.toBe(true);
  expect(eveOrder.isError).not.toBe(true);

  // Both outbox rows remain unsent (sent_at IS NULL).
  expect(await sql("SELECT count(*)::integer AS n FROM event_outbox WHERE org_id = $1 AND sent_at IS NULL", [ada.orgId], urls.admin)).toEqual([{ n: 1 }]);
  expect(await sql("SELECT count(*)::integer AS n FROM event_outbox WHERE org_id = $1 AND sent_at IS NULL", [eve.orgId], enterpriseUrls.admin)).toEqual([{ n: 1 }]);

  // Cron sweeps both shared and enterprise databases and enqueues publish messages.
  const recovered = captureEventsQueue();
  await worker.scheduled({} as ScheduledController, { ...env, EVENTS: recovered.EVENTS });
  const orgs = new Set(recovered.sent.filter((m) => m.kind === "publish").map((m) => m.envelope.orgId));
  expect(orgs.has(ada.orgId)).toBe(true);
  expect(orgs.has(eve.orgId)).toBe(true);

  // Processing the swept publish messages marks sent_at and fans out to each company's own subscriber.
  const pub = recovered.sent.splice(0);
  await deliverQueue(eventsQueueName, pub, { ...env, EVENTS: recovered.EVENTS });
  expect(await sql("SELECT count(*)::integer AS n FROM event_outbox WHERE org_id = $1 AND sent_at IS NULL", [ada.orgId], urls.admin)).toEqual([{ n: 0 }]);
  expect(await sql("SELECT count(*)::integer AS n FROM event_outbox WHERE org_id = $1 AND sent_at IS NULL", [eve.orgId], enterpriseUrls.admin)).toEqual([{ n: 0 }]);
  expect(recovered.sent.map((m) => m.envelope.orgId).sort()).toEqual([ada.orgId, eve.orgId].sort());

  // DLQ marks exhausted delivery abandoned cleanly.
  const dlqRes = await deliverQueue(eventsDlqName, recovered.sent, { ...env, EVENTS: recovered.EVENTS });
  expect(dlqRes.explicitAcks).toHaveLength(2);
});

it("refuses every bad webhook URL form, non-public DNS answers and redirects", async () => {
  const badUrls = [
    "http://hooks.example.com/events",
    "ftp://hooks.example.com/events",
    "https://hooks.example.com:8443/events",
    "https://user:pass@hooks.example.com/events",
    "https://user@hooks.example.com/events",
    "https://@hooks.example.com/events",
    "https://localhost/events",
    "https://sub.localhost/events",
    "https://localhost./events",
    "https://printer.local/events",
    "https://metadata.google.internal/events",
    "https://intranet/events",
    "https://127.0.0.1/events",
    "https://127.1/events",
    "https://2130706433/events", // Decimal 127.0.0.1
    "https://0x7f000001/events", // Hex 127.0.0.1
    "https://0177.0.0.1/events", // Octal 127.0.0.1
    "https://10.0.0.1/events",
    "https://172.16.0.1/events",
    "https://192.168.1.1/events",
    "https://169.254.169.254/latest/meta-data",
    "https://100.64.0.1/events",
    "https://0.0.0.0/events",
    "https://224.0.0.1/events",
    "https://[::1]/events",
    "https://[::]/events",
    "https://[fe80::1]/events",
    "https://[fc00::1]/events",
    "https://[fd12:3456::1]/events",
    "https://[ff02::1]/events",
    "https://[::ffff:127.0.0.1]/events",
    "https://[::ffff:10.0.0.1]/events",
    "https://[::ffff:7f00:1]/events",
    "https://[2001:db8::1]/events",
  ];
  for (const url of badUrls) {
    expect(validateWebhookUrl(url).ok, url).toBe(false);
  }
  expect(validateWebhookUrl("https://hooks.example.com/events").ok).toBe(true);
  expect(validateWebhookUrl("https://hooks.example.com:443/events").ok).toBe(true);
  expect(validateWebhookUrl("https://93.184.216.34/events").ok).toBe(true);
  expect(validateWebhookUrl("https://[2606:2800:220:1:248:1893:25c8:1946]/events").ok).toBe(true);

  // DNS resolving to a private IP or mixed public + private IPs is refused before any POST is sent.
  const net = mockNetwork({
    dns: {
      "rebind.example.com": { A: ["93.184.216.34", "169.254.169.254"] },
      "v6local.example.com": { AAAA: ["fe80::1"] },
    },
  });
  expect((await postWebhook("https://rebind.example.com/hook", "{}", {})).ok).toBe(false);
  expect((await postWebhook("https://v6local.example.com/hook", "{}", {})).ok).toBe(false);
  expect(net.calls).toHaveLength(0);

  // Redirects (302) are never followed and count as a failure.
  net.onPost = () => new Response(null, { status: 302, headers: { location: "https://169.254.169.254/secret" } });
  const redir = await postWebhook("https://redir.example.com/hook", "{}", {});
  expect(redir).toMatchObject({ ok: false, status: 302, redirected: true });
  expect(net.calls).toHaveLength(1);
  expect(net.calls[0].redirect).toBe("manual");

  // Subscription expires via DO alarm when TTL lapses.
  const secret = makeSecret();
  net.onPost = undefined;
  let now = Date.now();
  const stub = eventSubscriptionsFor(env, ada);
  await runInDurableObject(stub, (instance) => { instance.now = () => now; });
  await rpc(ada, "events/subscribe", {
    name: "order.created",
    delivery: { mode: "webhook", url: "https://ttl.example.com/hook", secret },
    ttlMs: minSubscriptionTtlMs,
  });
  now += minSubscriptionTtlMs + 1;
  expect(await runDurableObjectAlarm(stub)).toBe(true);
  expect(await stub.listMatching("order.created")).toEqual([]);
});

it("serves list_recent_events to any company member with filtering, pagination and 30-day retention", async () => {
  const { EVENTS } = captureEventsQueue();
  const customEnv = { ...env, EVENTS };
  for (let i = 0; i < 3; i++) {
    await runWithEnv(ada, customEnv, "tools/call", {
      name: "create_order",
      arguments: { customerId: 1, items: [{ productId: 1, quantity: 1 }] },
    });
  }
  // Non-admin member can read and paginate newest-first.
  const page1 = await callTool(member, "list_recent_events", { name: "order.created", limit: 2 });
  expect(page1.isError).not.toBe(true);
  expect(page1.structuredContent.events).toHaveLength(2);
  expect(page1.structuredContent.nextCursor).toBeTruthy();

  const page2 = await callTool(member, "list_recent_events", { name: "order.created", limit: 2, cursor: page1.structuredContent.nextCursor });
  expect(page2.structuredContent.events).toHaveLength(1);
  expect(page2.structuredContent.nextCursor).toBeNull();

  // Invalid cursor returns a clear ToolError.
  const bad = await callTool(member, "list_recent_events", { cursor: "abc" });
  expect(bad.isError).toBe(true);
  expect(bad.content[0].text).toContain("cursor");
});

it("keeps payload cursors behind earlier unacknowledged events when deliveries arrive out of order", async () => {
  const net = mockNetwork();
  const secret = makeSecret();
  const url = "https://order.example.com/hook";
  await rpc(ada, "events/subscribe", { name: "order.created", delivery: { mode: "webhook", url, secret } });

  const { EVENTS, sent } = captureEventsQueue();
  const customEnv = { ...env, EVENTS };
  await runWithEnv(ada, customEnv, "tools/call", { name: "create_order", arguments: { customerId: 1, items: [{ productId: 1, quantity: 1 }] } });
  await runWithEnv(ada, customEnv, "tools/call", { name: "create_order", arguments: { customerId: 1, items: [{ productId: 1, quantity: 2 }] } });

  const publishMsgs = sent.splice(0);
  expect(publishMsgs).toHaveLength(2);
  // Process the second publish message first: it flushes all unsent rows in position order.
  await deliverQueue(eventsQueueName, [publishMsgs[1]], customEnv);
  const deliverMsgs = sent.splice(0) as Extract<EventQueueMessage, { kind: "deliver" }>[];
  expect(deliverMsgs).toHaveLength(2);
  expect(deliverMsgs[0].position).toBeLessThan(deliverMsgs[1].position);
  const [firstDeliver, secondDeliver] = deliverMsgs;

  // Processing the second event's delivery first must NOT advance the payload cursor past the first event.
  net.calls.length = 0;
  await deliverQueue(eventsQueueName, [secondDeliver], customEnv);
  expect(net.calls).toHaveLength(1);
  const secondCursor = decodeEventCursor(JSON.parse(net.calls[0].body).cursor)!;
  expect(secondCursor.position).toBeLessThan(firstDeliver.position);

  // Refreshing while the first event is still unacknowledged also stays behind the first event.
  const midRefresh = await runWithEnv(ada, customEnv, "events/subscribe", { name: "order.created", delivery: { mode: "webhook", url, secret } });
  expect(decodeEventCursor(midRefresh.result.cursor)!.position).toBeLessThan(firstDeliver.position);
  sent.splice(0);

  // Once the first event is delivered and acknowledged, its payload cursor reaches the first event.
  await deliverQueue(eventsQueueName, [firstDeliver], customEnv);
  const firstCursor = decodeEventCursor(JSON.parse(net.calls[1].body).cursor)!;
  expect(firstCursor.position).toBeGreaterThanOrEqual(firstDeliver.position);

  // Processing the first publish message afterwards is a harmless no-op.
  await deliverQueue(eventsQueueName, [publishMsgs[0]], customEnv);
  expect(sent).toHaveLength(0);
});

it("does not miss an event committed while a subscription is being saved", async () => {
  mockNetwork();
  const { EVENTS, sent } = captureEventsQueue();
  const realStub = eventSubscriptionsFor(env, ada);
  let injected = false;
  const wrappedStub = {
    checkSubscribe: (...args: Parameters<typeof realStub.checkSubscribe>) => realStub.checkSubscribe(...args),
    registerEvents: (...args: Parameters<typeof realStub.registerEvents>) => realStub.registerEvents(...args),
    finishSync: (...args: Parameters<typeof realStub.finishSync>) => realStub.finishSync(...args),
    upsertSubscription: async (input: Parameters<typeof realStub.upsertSubscription>[0]) => {
      if (!injected) {
        injected = true;
        // Simulate an order committing and its publish running before upsertSubscription saves the row.
        await sql(
          `INSERT INTO event_outbox (org_id, event_id, position, name, data, sent_at)
           VALUES ($1, 'evt_race_1', 1, 'order.created', '{"orderId":1001,"total":10,"customerName":"Race"}'::jsonb, now())`,
          [ada.orgId],
        );
      }
      return realStub.upsertSubscription(input);
    },
  };
  const customEnv = {
    ...env,
    EVENTS,
    EVENT_SUBSCRIPTIONS: {
      idFromName: (name: string) => env.EVENT_SUBSCRIPTIONS.idFromName(name),
      get: () => wrappedStub,
    } as unknown as Env["EVENT_SUBSCRIPTIONS"],
  };

  const sub = await runWithEnv(ada, customEnv, "events/subscribe", {
    name: "order.created",
    delivery: { mode: "webhook", url: "https://race.example.com/hook", secret: makeSecret() },
  });
  expect(sub.error).toBeUndefined();
  expect(sent.map((m) => (m.kind === "deliver" ? m.eventId : ""))).toEqual(["evt_race_1"]);
});

it("replays past 50 events in pages up to 1,000 and marks truncated beyond 1,000", async () => {
  mockNetwork();
  const secret = makeSecret();
  const { EVENTS, sent } = captureEventsQueue();
  const customEnv = { ...env, EVENTS };

  // 250 events: exceeds the old 50-event cap and spans multiple pages with truncated: false.
  await sql(
    `INSERT INTO event_outbox (org_id, event_id, position, name, data, sent_at)
     SELECT $1, 'evt_p_' || g, g, 'order.created',
            jsonb_build_object('orderId', g, 'total', 10, 'customerName', 'Bulk'), now()
     FROM generate_series(1, 250) AS g`,
    [ada.orgId],
  );
  const sub250 = await runWithEnv(ada, customEnv, "events/subscribe", {
    name: "order.created",
    delivery: { mode: "webhook", url: "https://replay250.example.com/hook", secret },
    cursor: encodeEventCursor(0, Date.now()),
  });
  expect(sub250.error).toBeUndefined();
  expect(sub250.result.truncated).toBe(false);
  const msgs250 = sent.splice(0) as Extract<EventQueueMessage, { kind: "deliver" }>[];
  expect(msgs250).toHaveLength(250);
  expect(msgs250[0].position).toBe(1);
  expect(msgs250[249].position).toBe(250);

  // 1,005 events: replays the newest 1,000 and signals truncated: true.
  await resetSubscriptions(ada.orgId);
  await clearOutbox(ada.orgId);
  await sql(
    `INSERT INTO event_outbox (org_id, event_id, position, name, data, sent_at)
     SELECT $1, 'evt_big_' || g, g, 'order.created',
            jsonb_build_object('orderId', g, 'total', 10, 'customerName', 'Big'), now()
     FROM generate_series(1, $2) AS g`,
    [ada.orgId, maxReplayEvents + 5],
  );
  const subBig = await runWithEnv(ada, customEnv, "events/subscribe", {
    name: "order.created",
    delivery: { mode: "webhook", url: "https://replaybig.example.com/hook", secret },
    cursor: encodeEventCursor(0, Date.now()),
  });
  expect(subBig.error).toBeUndefined();
  expect(subBig.result.truncated).toBe(true);
  expect(decodeEventCursor(subBig.result.cursor)!.position).toBe(5);
  const msgsBig = sent.splice(0) as Extract<EventQueueMessage, { kind: "deliver" }>[];
  expect(msgsBig).toHaveLength(maxReplayEvents);
  expect(msgsBig[0].position).toBe(6);
  expect(msgsBig.at(-1)!.position).toBe(maxReplayEvents + 5);
});

it("fails subscribe on replay enqueue error and re-enqueues undelivered events on refresh", async () => {
  mockNetwork();
  const secret = makeSecret();
  const url = "https://retry-replay.example.com/hook";
  await sql(
    `INSERT INTO event_outbox (org_id, event_id, position, name, data, sent_at)
     VALUES
       ($1, 'evt_rep_1', 1, 'order.created', '{"orderId":1,"total":10,"customerName":"A"}'::jsonb, now()),
       ($1, 'evt_rep_2', 2, 'order.created', '{"orderId":2,"total":20,"customerName":"B"}'::jsonb, now())`,
    [ada.orgId],
  );

  // Enqueue failure during initial replay must NOT be swallowed.
  const broken = captureEventsQueue({ failSend: true });
  const failed = await runWithEnv(ada, { ...env, EVENTS: broken.EVENTS }, "events/subscribe", {
    name: "order.created",
    delivery: { mode: "webhook", url, secret },
    cursor: encodeEventCursor(0, Date.now()),
  });
  expect(failed.error).toBeDefined();

  // Retrying subscribe (now a refresh) re-enqueues both undelivered events.
  const working = captureEventsQueue();
  const customEnv = { ...env, EVENTS: working.EVENTS };
  const retried = await runWithEnv(ada, customEnv, "events/subscribe", {
    name: "order.created",
    delivery: { mode: "webhook", url, secret },
    cursor: encodeEventCursor(0, Date.now()),
  });
  expect(retried.error).toBeUndefined();
  const queued = working.sent.splice(0) as Extract<EventQueueMessage, { kind: "deliver" }>[];
  expect(queued.map((m) => m.eventId)).toEqual(["evt_rep_1", "evt_rep_2"]);

  // Deliver only the first event, then refresh again: only the still-undelivered second event is re-enqueued.
  await deliverQueue(eventsQueueName, [queued[0]], customEnv);
  const refreshed = await runWithEnv(ada, customEnv, "events/subscribe", {
    name: "order.created",
    delivery: { mode: "webhook", url, secret },
  });
  expect(refreshed.error).toBeUndefined();
  expect(working.sent.map((m) => (m.kind === "deliver" ? m.eventId : ""))).toEqual(["evt_rep_2"]);
});

it("keeps the real lastError after DLQ abandonment and never suspends delivery", async () => {
  const net = mockNetwork();
  const secret = makeSecret();
  const url = "https://dlq.example.com/hook";
  await rpc(ada, "events/subscribe", { name: "order.created", delivery: { mode: "webhook", url, secret } });

  const { EVENTS, sent } = captureEventsQueue();
  const customEnv = { ...env, EVENTS };
  await runWithEnv(ada, customEnv, "tools/call", { name: "create_order", arguments: { customerId: 1, items: [{ productId: 1, quantity: 1 }] } });
  await deliverQueue(eventsQueueName, sent.splice(0), customEnv);
  const deliverMsgs = sent.splice(0) as Extract<EventQueueMessage, { kind: "deliver" }>[];
  expect(deliverMsgs).toHaveLength(1);

  // Fail 12 times with timeout (more than the old suspension threshold of 10).
  net.onPost = () => { throw new DOMException("timed out", "TimeoutError"); };
  for (let attempt = 1; attempt <= 12; attempt++) {
    const res = await deliverQueue(eventsQueueName, deliverMsgs, customEnv, attempt);
    expect(res.retryMessages).toHaveLength(1);
  }
  const beforeDlq = await rpc(ada, "events/subscribe", { name: "order.created", delivery: { mode: "webhook", url, secret } });
  expect(beforeDlq.result.deliveryStatus).toMatchObject({ active: true, lastError: "timeout" });

  // Dead-lettering abandons the event, advances the watermark, and preserves lastError === "timeout".
  const dlq = await deliverQueue(eventsDlqName, deliverMsgs, customEnv);
  expect(dlq.explicitAcks).toEqual(["msg-1"]);
  const afterDlq = await rpc(ada, "events/subscribe", { name: "order.created", delivery: { mode: "webhook", url, secret } });
  expect(afterDlq.result.deliveryStatus).toMatchObject({ active: true, lastError: "timeout" });
  expect(afterDlq.result.deliveryStatus.failedSince).toBeTruthy();
  expect(decodeEventCursor(afterDlq.result.cursor)!.position).toBeGreaterThanOrEqual(deliverMsgs[0].position);
});

it("rate-limits unverified events/subscribe calls before making any network request", async () => {
  const net = mockNetwork({ onPost: () => Response.json({ challenge: "wrong" }) });
  const secret = makeSecret();

  for (let i = 0; i < writeRateLimit; i++) {
    const res = await rpc(ada, "events/subscribe", {
      name: "order.created",
      delivery: { mode: "webhook", url: `https://victim-${i}.example.com/hook`, secret },
    });
    expect(res.error?.code, `attempt ${i}`).toBe(callbackEndpointErrorCode);
  }

  const callsBefore = net.calls.length;
  const dohBefore = net.dohQueries.length;
  const blocked = await rpc(ada, "events/subscribe", {
    name: "order.created",
    delivery: { mode: "webhook", url: "https://victim-over-limit.example.com/hook", secret },
  });
  expect(blocked.error?.code).toBe(-32025);
  expect(net.calls.length).toBe(callsBefore);
  expect(net.dohQueries.length).toBe(dohBefore);
});

it("caps verification reply reads at 4 KB, cancels delivery reply bodies, and cleans up verified_urls via alarm", async () => {
  const secret = makeSecret();
  const net = mockNetwork();

  // 1) Verification reply larger than 4 KB is cancelled early and rejected with challenge_failed.
  let verifyPulled = 0;
  let verifyCancelled = false;
  net.onPost = () => new Response(new ReadableStream<Uint8Array>({
    pull(controller) {
      if (verifyPulled >= 10) { controller.close(); return; }
      verifyPulled++;
      controller.enqueue(new Uint8Array(1024).fill(65));
    },
    cancel() { verifyCancelled = true; },
  }, { highWaterMark: 0 }), { status: 200 });
  const oversized = await rpc(ada, "events/subscribe", {
    name: "order.created",
    delivery: { mode: "webhook", url: "https://huge.example.com/hook", secret },
  });
  expect(oversized.error?.code).toBe(callbackEndpointErrorCode);
  expect(oversized.error?.data).toEqual({ reason: "challenge_failed" });
  expect(verifyCancelled).toBe(true);
  expect(verifyPulled).toBeLessThanOrEqual(5);

  // 2) Normal delivery cancels the response body without reading a single chunk.
  net.onPost = undefined;
  const url = "https://cancel-body.example.com/hook";
  await rpc(ada, "events/subscribe", { name: "order.created", delivery: { mode: "webhook", url, secret } });
  const { EVENTS, sent } = captureEventsQueue();
  const customEnv = { ...env, EVENTS };
  await runWithEnv(ada, customEnv, "tools/call", { name: "create_order", arguments: { customerId: 1, items: [{ productId: 1, quantity: 1 }] } });
  await deliverQueue(eventsQueueName, sent.splice(0), customEnv);
  const deliverMsgs = sent.splice(0);

  let deliveryPulled = 0;
  let deliveryCancelled = false;
  net.onPost = () => new Response(new ReadableStream<Uint8Array>({
    pull(controller) {
      deliveryPulled++;
      controller.enqueue(new TextEncoder().encode("huge unused body"));
      controller.close();
    },
    cancel() { deliveryCancelled = true; },
  }, { highWaterMark: 0 }), { status: 200 });
  const delivered = await deliverQueue(eventsQueueName, deliverMsgs, customEnv);
  expect(delivered.explicitAcks).toEqual(["msg-1"]);
  expect(deliveryPulled).toBe(0);
  expect(deliveryCancelled).toBe(true);

  // 3) After the last subscription is unsubscribed, the DO alarm still fires to prune verified_urls.
  let now = Date.now();
  const stub = eventSubscriptionsFor(env, ada);
  await runInDurableObject(stub, (instance) => { instance.now = () => now; });
  await rpc(ada, "events/unsubscribe", { name: "order.created", delivery: { url } });
  const subId = await deriveSubscriptionId(ada.orgId, ada.userId, url, "order.created", "{}");
  expect((await stub.checkSubscribe(ada.userId, url, subId)).verified).toBe(true);
  now += verificationCacheTtlMs + 1;
  expect(await runDurableObjectAlarm(stub)).toBe(true);
  expect((await stub.checkSubscribe(ada.userId, url, subId)).verified).toBe(false);
});
