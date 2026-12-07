import { ProtocolError, ProtocolErrorCode } from "@modelcontextprotocol/server";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { decodeWebhookSecret, enqueueReplayEvents, verifyCallbackEndpoint } from "./delivery";
import {
  decodeEventCursor, defaultPollIntervalMs, defaultPollMaxEvents, eventDataSchema, eventDescriptors,
  eventNameSchema, eventRetentionMs, eventsExtensionId, findEventDescriptor, maxPollMaxEvents,
  maxReplayEvents, planReplay, pollOutbox, readReplayPage, replayPageSize,
} from "./events";
import { canonicalJson, deriveSubscriptionId, eventSubscriptionsFor, maxSubscriptionsPerUser } from "./subscriptions";
import type { ToolContext } from "./tools/shared";
import { userStateFor, writeRateLimit } from "./user-state";
import { validateWebhookUrl } from "./webhook-url";

const [notFoundCode, resourceExhaustedCode, unsupportedCode] = [-32023, -32025, -32026];
const maxEventAgeMs = 365 * 24 * 60 * 60 * 1000;
const metaField = z.record(z.string(), z.unknown()).optional();

const listParamsSchema = z.strictObject({ cursor: z.string().max(128).optional(), _meta: metaField });
const listResultSchema = z.strictObject({
  events: z.array(z.strictObject({
    name: eventNameSchema,
    description: z.string(),
    delivery: z.array(z.enum(["poll", "push", "webhook"])).min(1),
    inputSchema: z.record(z.string(), z.unknown()),
    payloadSchema: z.record(z.string(), z.unknown()),
  })),
  nextCursor: z.string().optional(),
});

const occurrenceSchema = z.strictObject({ eventId: z.string(), name: eventNameSchema, timestamp: z.string(), data: eventDataSchema });
const pollParamsSchema = z.strictObject({
  name: z.string().min(1).max(80),
  arguments: z.record(z.string(), z.unknown()).optional(),
  cursor: z.string().max(128).nullable().optional(),
  maxAgeMs: z.int().min(0).max(maxEventAgeMs).optional(),
  maxEvents: z.int().min(1).max(maxPollMaxEvents).optional(),
  _meta: metaField,
});
const pollResultSchema = z.strictObject({
  events: z.array(occurrenceSchema),
  cursor: z.string().nullable(),
  truncated: z.boolean(),
  hasMore: z.boolean(),
  nextPollMs: z.int().min(1),
});

const subscribeParamsSchema = z.strictObject({
  name: z.string().min(1).max(80),
  arguments: z.record(z.string(), z.unknown()).optional(),
  delivery: z.strictObject({
    mode: z.string().min(1).max(32),
    url: z.string().min(1).max(2_048),
    secret: z.string().min(1).max(200),
  }),
  cursor: z.string().max(128).nullable().optional(),
  maxAgeMs: z.int().min(0).max(maxEventAgeMs).optional(),
  ttlMs: z.int().min(1).max(maxEventAgeMs).nullable().optional(),
  _meta: metaField,
});
const subscribeResultSchema = z.strictObject({
  id: z.string(),
  refreshBefore: z.string().nullable(),
  cursor: z.string().nullable(),
  truncated: z.boolean(),
  deliveryStatus: z.strictObject({
    active: z.boolean(),
    lastDeliveryAt: z.string().nullable(),
    lastError: z.enum(["connection_refused", "timeout", "tls_error", "http_4xx", "http_5xx", "challenge_failed"]).nullable(),
    failedSince: z.string().optional(),
  }).optional(),
});

const unsubscribeParamsSchema = z.strictObject({
  name: z.string().min(1).max(80),
  arguments: z.record(z.string(), z.unknown()).optional(),
  delivery: z.strictObject({ url: z.string().min(1).max(2_048) }),
  _meta: metaField,
});
const emptyResultSchema = z.strictObject({});

function resolveEvent(name: string, args: Record<string, unknown> | undefined, mode: "poll" | "webhook") {
  const descriptor = findEventDescriptor(name);
  if (!descriptor) throw new ProtocolError(notFoundCode, `Unknown event type: ${name}.`, { kind: "event" });
  if (!(descriptor.delivery as readonly string[]).includes(mode)) {
    throw new ProtocolError(unsupportedCode, `Delivery mode '${mode}' is not supported for ${name}.`, { feature: "deliveryMode", value: mode });
  }
  if (args && Object.keys(args).length > 0) {
    throw new ProtocolError(ProtocolErrorCode.InvalidParams, `Event '${name}' does not accept subscription arguments.`);
  }
  return descriptor;
}

export function registerEventMethods(server: McpServer, { env, tenant, inTenant }: ToolContext) {
  // Advertised on both server/discover (2026-07-28) and initialize (2025-11-25).
  server.server.registerCapabilities({ extensions: { [eventsExtensionId]: {} } });

  server.server.setRequestHandler("events/list", { params: listParamsSchema, result: listResultSchema }, async ({ cursor }) => {
    if (cursor !== undefined) throw new ProtocolError(ProtocolErrorCode.InvalidParams, "Invalid pagination cursor.");
    return {
      events: eventDescriptors.map((d) => ({
        name: d.name, description: d.description, delivery: [...d.delivery], inputSchema: { ...d.inputSchema }, payloadSchema: d.payloadSchema,
      })),
    };
  });

  server.server.setRequestHandler("events/poll", { params: pollParamsSchema, result: pollResultSchema }, async (params) => {
    const descriptor = resolveEvent(params.name, params.arguments, "poll");
    const polled = await inTenant((query) => pollOutbox(query, tenant.orgId, {
      name: descriptor.name, cursor: params.cursor, maxAgeMs: params.maxAgeMs, maxEvents: params.maxEvents ?? defaultPollMaxEvents,
    }));
    if (!polled) throw new ProtocolError(ProtocolErrorCode.InvalidParams, "Invalid cursor.");
    return {
      events: polled.events.map(({ eventId, name, timestamp, data }) => ({ eventId, name, timestamp, data })),
      cursor: polled.cursor, truncated: polled.truncated, hasMore: polled.hasMore, nextPollMs: defaultPollIntervalMs,
    };
  });

  server.server.setRequestHandler("events/subscribe", { params: subscribeParamsSchema, result: subscribeResultSchema }, async (params) => {
    if (params.delivery.mode !== "webhook") {
      throw new ProtocolError(unsupportedCode, `Unsupported delivery mode: ${params.delivery.mode}.`, { feature: "deliveryMode", value: params.delivery.mode });
    }
    const descriptor = resolveEvent(params.name, params.arguments, "webhook");
    if (!decodeWebhookSecret(params.delivery.secret)) {
      throw new ProtocolError(ProtocolErrorCode.InvalidParams, "delivery.secret must be whsec_ followed by base64 encoding 24 to 64 bytes.");
    }
    const checkedUrl = validateWebhookUrl(params.delivery.url);
    if (!checkedUrl.ok) throw new ProtocolError(ProtocolErrorCode.InvalidParams, checkedUrl.reason);
    if (params.cursor !== undefined && params.cursor !== null && !decodeEventCursor(params.cursor)) {
      throw new ProtocolError(ProtocolErrorCode.InvalidParams, "Invalid cursor.");
    }

    const argsJson = canonicalJson(params.arguments ?? {});
    const id = await deriveSubscriptionId(tenant.orgId, tenant.userId, checkedUrl.url, descriptor.name, argsJson);
    const stub = eventSubscriptionsFor(env, tenant);
    const pre = await stub.checkSubscribe(tenant.userId, checkedUrl.url, id);
    if (!pre.exists && pre.count >= maxSubscriptionsPerUser) {
      throw new ProtocolError(resourceExhaustedCode, `At most ${maxSubscriptionsPerUser} subscriptions per person.`, { limit: "subscriptions", max: maxSubscriptionsPerUser });
    }
    if (!pre.verified) {
      // Count every subscribe that triggers an outbound verification POST against the caller's write rate limit.
      const limit = await userStateFor(env, tenant).checkWriteRateLimit();
      if (!limit.allowed) {
        const unit = limit.retryAfterSeconds === 1 ? "second" : "seconds";
        throw new ProtocolError(
          resourceExhaustedCode,
          `Rate limit reached: at most ${writeRateLimit} write calls per minute. Try again in ${limit.retryAfterSeconds} ${unit}.`,
          { limit: "rate", max: writeRateLimit, retryAfterSeconds: limit.retryAfterSeconds },
        );
      }
      await verifyCallbackEndpoint(checkedUrl.url, params.delivery.secret, id);
    }

    const plan = await inTenant((query) => planReplay(query, tenant.orgId, {
      name: descriptor.name, cursor: params.cursor, maxAgeMs: params.maxAgeMs, maxCap: maxReplayEvents,
    }));
    if (!plan) throw new ProtocolError(ProtocolErrorCode.InvalidParams, "Invalid cursor.");

    // Save the subscription first so events committing right after planReplay are caught by the replay query below.
    const saved = await stub.upsertSubscription({
      id, userId: tenant.userId, url: checkedUrl.url, name: descriptor.name, argsJson, secret: params.delivery.secret,
      ttlMs: params.ttlMs, watermarkPos: plan.startPos, watermarkTs: plan.nowMs, verifiedNow: !pre.verified,
    });
    if (!saved.ok) {
      throw new ProtocolError(resourceExhaustedCode, `At most ${maxSubscriptionsPerUser} subscriptions per person.`, { limit: "subscriptions", max: maxSubscriptionsPerUser });
    }

    // Re-enqueue everything undelivered after the watermark (in pages up to 1,000), including retries after a failed enqueue.
    const floorMs = saved.isRefresh ? plan.nowMs - eventRetentionMs : plan.floorMs;
    let truncated = saved.isRefresh ? false : plan.truncated;
    let afterPos = saved.watermarkPos;
    let replayed = 0;
    while (replayed < maxReplayEvents) {
      const page = await inTenant((query) => readReplayPage(query, tenant.orgId, {
        name: descriptor.name, afterPosition: afterPos, floorMs, limit: Math.min(replayPageSize, maxReplayEvents - replayed),
      }));
      if (page.events.length === 0) break;
      const registered = await stub.registerEvents(
        page.events.map(({ eventId, position, name }) => ({ eventId, position, name })),
        { id, userId: tenant.userId },
      );
      const toSend = page.events.filter((_, i) => registered[i].subscribers.length > 0);
      if (toSend.length > 0) await enqueueReplayEvents(env, tenant, id, toSend);
      replayed += page.events.length;
      afterPos = page.events.at(-1)!.position;
      if (!page.hasMore) break;
      if (replayed >= maxReplayEvents) truncated = true;
    }

    const cursor = (await stub.finishSync(id, tenant.userId, Math.max(plan.head, afterPos), plan.nowMs)) ?? saved.cursor;
    return {
      id: saved.id, refreshBefore: saved.refreshBefore, cursor, truncated,
      ...(saved.deliveryStatus ? { deliveryStatus: saved.deliveryStatus } : {}),
    };
  });

  server.server.setRequestHandler("events/unsubscribe", { params: unsubscribeParamsSchema, result: emptyResultSchema }, async (params) => {
    const descriptor = resolveEvent(params.name, params.arguments, "webhook");
    const checkedUrl = validateWebhookUrl(params.delivery.url);
    if (!checkedUrl.ok) throw new ProtocolError(ProtocolErrorCode.InvalidParams, checkedUrl.reason);
    const id = await deriveSubscriptionId(tenant.orgId, tenant.userId, checkedUrl.url, descriptor.name, canonicalJson(params.arguments ?? {}));
    if (!(await eventSubscriptionsFor(env, tenant).unsubscribe(id, tenant.userId))) {
      throw new ProtocolError(notFoundCode, "Subscription not found.", { kind: "subscription" });
    }
    return {};
  });
}
