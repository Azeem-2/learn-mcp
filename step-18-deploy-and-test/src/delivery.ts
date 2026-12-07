import { ProtocolError } from "@modelcontextprotocol/server";
import { writeAudit } from "./audit";
import { eventQueueMessageSchema, eventsQueueName, isEventsDlq, isEventsQueue, readUnsentOutbox, replayPageSize } from "./events";
import type { EventQueueMessage, OutboxEvent } from "./events";
import { findMembership } from "./membership";
import { withSpan } from "./observability";
import { eventSubscriptionsFor } from "./subscriptions";
import type { SubscriberRecord } from "./subscriptions";
import { inTenantDatabase, tenantEnvelope, tenantRoute } from "./tenant";
import type { Tenant } from "./tenant";
import { maxVerificationResponseBytes, postWebhook } from "./webhook-url";

export const callbackEndpointErrorCode = -32015;
export const serviceCronIdentity = "service:events-cron";

export function decodeWebhookSecret(secret: string): Uint8Array | null {
  if (!secret.startsWith("whsec_")) return null;
  const encoded = secret.slice("whsec_".length);
  if (encoded.length === 0 || encoded.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) return null;
  let raw: string;
  try { raw = atob(encoded); } catch { return null; }
  return btoa(raw) === encoded && raw.length >= 24 && raw.length <= 64 ? Uint8Array.from(raw, (ch) => ch.charCodeAt(0)) : null;
}

export function constantTimeEqual(a: string, b: string): boolean {
  const [ab, bb] = [new TextEncoder().encode(a), new TextEncoder().encode(b)];
  let diff = ab.length ^ bb.length;
  for (let i = 0; i < Math.max(ab.length, bb.length); i++) diff |= (ab[i] ?? 0) ^ (bb[i] ?? 0);
  return diff === 0;
}

export async function signWebhook(secret: string, webhookId: string, timestamp: number, body: string): Promise<string> {
  const keyBytes = decodeWebhookSecret(secret);
  if (!keyBytes) throw new Error("Invalid webhook signing secret.");
  const key = await crypto.subtle.importKey("raw", keyBytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${webhookId}.${timestamp}.${body}`)));
  return `v1,${btoa(String.fromCharCode(...sig))}`;
}

export async function verifyWebhookSignature(secret: string, webhookId: string, timestamp: number, body: string, header: string): Promise<boolean> {
  const expected = await signWebhook(secret, webhookId, timestamp, body);
  return header.trim().split(/\s+/).some((candidate) => constantTimeEqual(candidate, expected));
}

async function signedHeaders(secrets: string[], webhookId: string, subscriptionId: string, body: string): Promise<Record<string, string>> {
  const timestamp = Math.floor(Date.now() / 1000);
  const signatures = await Promise.all(secrets.map((secret) => signWebhook(secret, webhookId, timestamp, body)));
  return {
    "content-type": "application/json",
    "webhook-id": webhookId,
    "webhook-timestamp": String(timestamp),
    "webhook-signature": signatures.join(" "),
    "x-mcp-subscription-id": subscriptionId,
  };
}

// Sends the signed verification challenge during events/subscribe and compares the echoed nonce in constant time.
export async function verifyCallbackEndpoint(url: string, secret: string, subscriptionId: string): Promise<void> {
  const challenge = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))
    .replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  const body = JSON.stringify({ type: "verification", challenge });
  const headers = await signedHeaders([secret], `msg_verification_${crypto.randomUUID().replaceAll("-", "")}`, subscriptionId, body);
  const result = await postWebhook(url, body, headers, { maxResponseBytes: maxVerificationResponseBytes });
  if (!result.ok) {
    throw new ProtocolError(callbackEndpointErrorCode, "Callback endpoint verification failed.", {
      reason: result.redirected ? "challenge_failed" : result.reason,
    });
  }
  let parsed: unknown;
  try { parsed = JSON.parse(result.body); } catch { parsed = null; }
  const echoed = parsed !== null && typeof parsed === "object" ? (parsed as Record<string, unknown>).challenge : undefined;
  if (typeof echoed !== "string" || !constantTimeEqual(echoed, challenge)) {
    throw new ProtocolError(callbackEndpointErrorCode, "Callback endpoint verification failed.", { reason: "challenge_failed" });
  }
}

// Control messages are best-effort: receivers like ChatGPT that reject `terminated` must never break delivery.
async function sendTerminatedBestEffort(sub: SubscriberRecord): Promise<void> {
  const body = JSON.stringify({ type: "terminated", error: { code: -32024, message: "Forbidden", data: { reason: "Access revoked" } } });
  try {
    const headers = await signedHeaders([sub.secret], `msg_terminated_${crypto.randomUUID().replaceAll("-", "")}`, sub.id, body);
    await postWebhook(sub.url, body, headers);
  } catch { /* Intentionally ignored. */ }
}

// Cloudflare Queues caps sendBatch at 100 messages per call.
async function sendBatched(queue: Queue, messages: { body: EventQueueMessage }[], orgId: string): Promise<void> {
  await withSpan("queue.send_batch", {
    "messaging.system": "cloudflare_queues",
    "messaging.destination": eventsQueueName,
    "messaging.batch.size": messages.length,
    "tenant.org_id": orgId,
  }, async () => {
    for (let i = 0; i < messages.length; i += 100) await queue.sendBatch(messages.slice(i, i + 100));
  });
}

// Called only after the Postgres transaction commits. If enqueueing fails, sent_at stays NULL and cron recovers it.
export async function publishOutboxPositions(env: Env, tenant: Tenant, positions: number[]): Promise<void> {
  if (positions.length === 0) return;
  try {
    await withSpan("queue.send", {
      "messaging.system": "cloudflare_queues",
      "messaging.destination": eventsQueueName,
      "tenant.org_id": tenant.orgId,
    }, () => env.EVENTS.send({ kind: "publish", envelope: tenantEnvelope(tenant) }));
  } catch (error) {
    console.error("Event queue send failed", { errorType: error instanceof Error ? error.name : typeof error });
  }
}

const deliverMessage = (envelope: { orgId: string; userId: string; requestId: string }, subscriptionId: string, event: OutboxEvent) => ({
  body: { kind: "deliver" as const, envelope, subscriptionId, ...event },
});

export async function enqueueReplayEvents(env: Env, tenant: Tenant, subscriptionId: string, events: OutboxEvent[]): Promise<void> {
  if (events.length === 0) return;
  const envelope = tenantEnvelope(tenant);
  await sendBatched(env.EVENTS, events.map((event) => deliverMessage(envelope, subscriptionId, event)), tenant.orgId);
}

// Flushes every unsent outbox row for the company in position order, registering each batch as in flight
// before enqueueing deliveries so no payload cursor can skip an earlier event.
async function processPublish(env: Env, message: Extract<EventQueueMessage, { kind: "publish" }>): Promise<void> {
  const { orgId, userId: actor, requestId } = message.envelope;
  const route = await tenantRoute(env, orgId);
  const stub = eventSubscriptionsFor(env, { orgId });
  const membership = new Map<string, boolean>();
  let publishedAny = false;

  for (let afterPos = 0; ;) {
    const events = await inTenantDatabase(env, { orgId, database: route.database }, (query) => readUnsentOutbox(query, orgId, afterPos));
    if (events.length === 0) break;
    publishedAny = true;

    const registered = await stub.registerEvents(events.map(({ eventId, position, name }) => ({ eventId, position, name })));
    const deliveries: { body: EventQueueMessage }[] = [];
    for (let i = 0; i < events.length; i++) {
      for (const sub of registered[i].subscribers) {
        if (!membership.has(sub.userId)) membership.set(sub.userId, Boolean(await findMembership(env.AUTH_DB, sub.userId, orgId)));
        if (!membership.get(sub.userId)) {
          const removed = await stub.removeById(sub.id);
          if (removed) await sendTerminatedBestEffort(removed);
          await writeAudit(env, { orgId, database: route.database }, {
            actor: sub.userId,
            tool: "background:event_delivery",
            result: "refused",
            requestId,
          });
          continue;
        }
        deliveries.push(deliverMessage({ orgId, userId: sub.userId, requestId }, sub.id, events[i]));
      }
    }

    // Send separate per-subscriber messages so one slow endpoint never holds up others.
    if (deliveries.length > 0) await sendBatched(env.EVENTS, deliveries, orgId);
    const positions = events.map(({ position }) => position);
    await inTenantDatabase(env, { orgId, database: route.database }, (query) =>
      query("UPDATE event_outbox SET sent_at = now() WHERE org_id = $1 AND position = ANY($2::bigint[]) AND sent_at IS NULL", [orgId, positions]));
    afterPos = positions.at(-1)!;
    if (events.length < replayPageSize) break;
  }
  if (publishedAny) {
    await writeAudit(env, { orgId, database: route.database }, {
      actor,
      tool: "background:events_publish",
      result: "ok",
      requestId,
    });
  }
}

async function processDeliver(env: Env, message: Extract<EventQueueMessage, { kind: "deliver" }>, isDeadLetter: boolean): Promise<{ retry: boolean }> {
  const { orgId, userId, requestId } = message.envelope;
  const stub = eventSubscriptionsFor(env, { orgId });
  if (!(await findMembership(env.AUTH_DB, userId, orgId))) {
    const removed = await stub.removeById(message.subscriptionId);
    if (removed) await sendTerminatedBestEffort(removed);
    await writeAudit(env, { orgId }, { actor: userId, tool: "background:event_delivery", result: "refused", requestId });
    return { retry: false };
  }
  const nowIso = new Date().toISOString();
  if (isDeadLetter) {
    // Abandon the event without overwriting the real lastError recorded by the failed attempts.
    await stub.recordDeliveryOutcome(message.subscriptionId, message.eventId, message.position, { ok: false, abandon: true, at: nowIso });
    await writeAudit(env, { orgId }, { actor: userId, tool: "background:event_delivery", result: "error", requestId });
    return { retry: false };
  }
  const eventTsMs = Date.parse(message.timestamp);
  const prepared = await stub.prepareDelivery(message.subscriptionId, userId, message.eventId, message.position, eventTsMs);
  if (prepared.status !== "ready") return { retry: false };

  const body = JSON.stringify({ eventId: message.eventId, name: message.name, timestamp: message.timestamp, data: message.data, cursor: prepared.cursor });
  const result = await postWebhook(prepared.url, body, await signedHeaders(prepared.secrets, message.eventId, message.subscriptionId, body));
  if (result.ok) {
    await stub.recordDeliveryOutcome(message.subscriptionId, message.eventId, message.position, { ok: true, at: nowIso, eventTsMs });
    await writeAudit(env, { orgId }, { actor: userId, tool: "background:event_delivery", result: "ok", requestId });
    return { retry: false };
  }
  const nonRetryable = result.status === 410 || result.status === 413;
  await stub.recordDeliveryOutcome(message.subscriptionId, message.eventId, message.position, { ok: false, reason: result.reason, abandon: nonRetryable, at: nowIso });
  if (nonRetryable) {
    await writeAudit(env, { orgId }, { actor: userId, tool: "background:event_delivery", result: "error", requestId });
  }
  return { retry: !nonRetryable };
}

export async function handleEventQueue(batch: MessageBatch, env: Env): Promise<void> {
  const isDeadLetter = isEventsDlq(batch.queue);
  if (!isDeadLetter && !isEventsQueue(batch.queue)) { batch.ackAll(); return; }
  await withSpan("queue.consume", {
    "messaging.system": "cloudflare_queues",
    "messaging.source": batch.queue,
    "messaging.batch.size": batch.messages.length,
  }, async () => {
    for (const message of batch.messages) {
      const parsed = eventQueueMessageSchema.safeParse(message.body);
      if (!parsed.success) { message.ack(); continue; }
      const delaySeconds = Math.min(300, 5 * 2 ** Math.max(0, message.attempts - 1));
      try {
        if (parsed.data.kind === "publish") {
          if (!isDeadLetter) await processPublish(env, parsed.data);
          message.ack();
        } else {
          const outcome = await processDeliver(env, parsed.data, isDeadLetter);
          if (outcome.retry) message.retry({ delaySeconds }); else message.ack();
        }
      } catch (error) {
        console.error("Event queue message failed", { queue: batch.queue, errorType: error instanceof Error ? error.name : typeof error });
        message.retry({ delaySeconds });
      }
    }
  });
}

// Cron sweep: runs as the least-privilege stockroom_cron DB role (SELECT on tenants and event_outbox,
// INSERT on audit_log) and records every queued company sweep under service:events-cron.
export async function sweepUnsentEvents(env: Env): Promise<number> {
  const cronOptions = { role: "stockroom_cron" as const };
  let queued = 0;
  let lastId = "";
  while (true) {
    const { results } = await env.AUTH_DB.prepare("SELECT id FROM organization WHERE id > ? ORDER BY id LIMIT 200").bind(lastId).all<{ id: string }>();
    if (results.length === 0) break;
    for (const { id: orgId } of results) {
      lastId = orgId;
      try {
        const route = await tenantRoute(env, orgId, cronOptions);
        const [found] = await inTenantDatabase(env, { orgId, database: route.database }, (query) =>
          query<{ hasUnsent: boolean }>(
            `SELECT EXISTS (SELECT 1 FROM event_outbox
               WHERE org_id = $1 AND sent_at IS NULL AND created_at >= now() - interval '30 days') AS "hasUnsent"`,
            [orgId],
          ), cronOptions);
        if (!found?.hasUnsent) continue;
        const requestId = crypto.randomUUID();
        await withSpan("queue.send", {
          "messaging.system": "cloudflare_queues",
          "messaging.destination": eventsQueueName,
          "tenant.org_id": orgId,
        }, () => env.EVENTS.send({ kind: "publish", envelope: { orgId, userId: serviceCronIdentity, requestId } }));
        await writeAudit(
          env,
          { orgId, database: route.database },
          { actor: serviceCronIdentity, tool: "scheduled:sweep_unsent_events", result: "ok", requestId },
          cronOptions,
        );
        queued += 1;
      } catch (error) {
        console.error("Event cron sweep failed for company", { errorType: error instanceof Error ? error.name : typeof error });
      }
    }
    if (results.length < 200) break;
  }
  return queued;
}
