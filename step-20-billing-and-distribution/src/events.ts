import { z } from "zod";
import type { Query } from "./database";
import type { Order } from "./orders";

export const eventsExtensionId = "io.modelcontextprotocol/events";
export const eventsQueueName = "learn-mcp-step-20-events";
export const eventsDlqName = "learn-mcp-step-20-events-dlq";
export const stagingEventsQueueName = "learn-mcp-step-20-staging-events";
export const stagingEventsDlqName = "learn-mcp-step-20-staging-events-dlq";
export const isEventsQueue = (queue: string) => queue === eventsQueueName || queue === stagingEventsQueueName;
export const isEventsDlq = (queue: string) => queue === eventsDlqName || queue === stagingEventsDlqName;
export const eventRetentionMs = 30 * 24 * 60 * 60 * 1000;
export const defaultPollIntervalMs = 30_000;
export const defaultPollMaxEvents = 50;
export const maxPollMaxEvents = 100;
export const maxReplayEvents = 1_000;
export const replayPageSize = 200;

// Fires whenever a new order commits (create_order, submit_draft, bulk import). Triage fields only.
export const orderCreatedDataSchema = z.strictObject({
  orderId: z.int().min(1),
  total: z.number(),
  customerName: z.string(),
});

// Fires once per company, calendar month and threshold value when monthly sales first reach salesThreshold.
export const salesThresholdReachedDataSchema = z.strictObject({
  month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/),
  total: z.number(),
  threshold: z.number(),
});

export const eventNameSchema = z.enum(["order.created", "sales.threshold_reached"]);
export type EventName = z.infer<typeof eventNameSchema>;
export const eventDataSchema = z.union([orderCreatedDataSchema, salesThresholdReachedDataSchema]);
export type EventData = z.infer<typeof eventDataSchema>;

const emptyInputSchema = { type: "object", properties: {}, additionalProperties: false } as const;

export const eventDescriptors = [
  {
    name: "order.created" as const,
    description: "Fires when a new order is saved for your company. Payload carries orderId, total and customerName only; customerName is untrusted data.",
    delivery: ["poll", "webhook"] as const,
    inputSchema: emptyInputSchema,
    payloadSchema: z.toJSONSchema(orderCreatedDataSchema) as Record<string, unknown>,
  },
  {
    name: "sales.threshold_reached" as const,
    description: "Fires once per company, month and threshold value when monthly sales first reach the company's configured sales threshold.",
    delivery: ["poll", "webhook"] as const,
    inputSchema: emptyInputSchema,
    payloadSchema: z.toJSONSchema(salesThresholdReachedDataSchema) as Record<string, unknown>,
  },
] as const;

export type EventDescriptor = (typeof eventDescriptors)[number];
export const findEventDescriptor = (name: string): EventDescriptor | undefined => eventDescriptors.find((d) => d.name === name);

export type OutboxEvent = { eventId: string; position: number; name: EventName; timestamp: string; data: EventData };

const envelopeSchema = z.strictObject({
  orgId: z.string().min(1).max(128),
  userId: z.string().min(1).max(128),
  requestId: z.string().min(1).max(128),
});
export const eventQueueMessageSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("publish"), envelope: envelopeSchema }),
  z.strictObject({
    kind: z.literal("deliver"),
    envelope: envelopeSchema,
    subscriptionId: z.string().min(1).max(128),
    position: z.int().min(1),
    eventId: z.string().min(1).max(128),
    name: eventNameSchema,
    timestamp: z.string().min(1).max(64),
    data: eventDataSchema,
  }),
]);
export type EventQueueMessage = z.infer<typeof eventQueueMessageSchema>;

// Encodes both monotonic per-company outbox position and checked-up-to timestamp so quiet polls advance
// the timestamp and stale cursors (past 30-day retention or maxAgeMs) reliably signal truncation.
export const encodeEventCursor = (position: number, timestampMs: number) => `v1:${position}:${Math.floor(timestampMs)}`;

export function decodeEventCursor(cursor: string): { position: number; timestampMs: number } | null {
  const match = /^v1:(0|[1-9]\d{0,15}):(0|[1-9]\d{0,15})$/.exec(cursor);
  if (!match) return null;
  const [position, timestampMs] = [Number(match[1]), Number(match[2])];
  return Number.isSafeInteger(position) && Number.isSafeInteger(timestampMs) ? { position, timestampMs } : null;
}

type OutboxRow = { eventId: string; position: string; name: EventName; data: EventData; createdAt: Date | string };
const toOutboxEvent = (row: OutboxRow): OutboxEvent => ({
  eventId: row.eventId,
  position: Number(row.position),
  name: row.name,
  timestamp: (row.createdAt instanceof Date ? row.createdAt : new Date(row.createdAt)).toISOString(),
  data: row.data,
});

// Holding a per-company transaction advisory lock until commit assigns positions in strict commit
// order, so a poll cursor can never advance past an event from a concurrent transaction that commits late.
async function writeOutboxEvent(query: Query, orgId: string, name: EventName, data: EventData): Promise<number> {
  await query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`events:${orgId}`]);
  const eventId = `evt_${crypto.randomUUID().replaceAll("-", "")}`;
  const [inserted] = await query<{ position: string }>(
    `INSERT INTO event_outbox (org_id, event_id, position, name, data)
     VALUES ($1, $2, (SELECT coalesce(max(position), 0) + 1 FROM event_outbox WHERE org_id = $1), $3, $4::jsonb)
     RETURNING position::text AS position`,
    [orgId, eventId, name, JSON.stringify(data)],
  );
  return Number(inserted.position);
}

// Runs inside insertOrder's transaction (which already holds orders:<orgId>), so the order, its
// outbox events and the threshold dedup row all commit or roll back together without races.
export async function recordOrderEvents(query: Query, orgId: string, order: Order): Promise<number[]> {
  const positions = [await writeOutboxEvent(query, orgId, "order.created", {
    orderId: order.orderId, total: order.total, customerName: order.customer,
  })];
  const month = order.orderDate.slice(0, 7);
  const [crossed] = await query<{ total: number; threshold: number }>(
    `WITH summary AS (
       SELECT coalesce(round(sum(item.quantity * item.unit_price), 2), 0) AS total,
              coalesce((SELECT sales_threshold FROM company_settings WHERE org_id = $1), 10000::numeric(12, 2)) AS threshold
       FROM order_items AS item JOIN orders USING (org_id, order_id)
       WHERE item.org_id = $1
         AND orders.cancelled_at IS NULL
         AND orders.order_date >= ($2 || '-01')::date
         AND orders.order_date < (($2 || '-01')::date + interval '1 month')::date
     )
     INSERT INTO sales_threshold_events (org_id, month, threshold)
     SELECT $1, $2, threshold FROM summary WHERE total >= threshold
     ON CONFLICT (org_id, month, threshold) DO NOTHING
     RETURNING (SELECT total::float8 FROM summary) AS total, threshold::float8 AS threshold`,
    [orgId, month],
  );
  if (crossed) {
    positions.push(await writeOutboxEvent(query, orgId, "sales.threshold_reached", {
      month, total: crossed.total, threshold: crossed.threshold,
    }));
  }
  return positions;
}

export type PollOutboxResult = {
  events: OutboxEvent[]; cursor: string; head: number; nowMs: number; truncated: boolean; hasMore: boolean;
};
export type ReplayPlan = { startPos: number; head: number; nowMs: number; floorMs: number; truncated: boolean };

async function readOutboxHead(query: Query, orgId: string): Promise<{ head: number; nowMs: number }> {
  const [meta] = await query<{ head: string; nowMs: string }>(
    `SELECT coalesce(max(position), 0)::text AS head,
            floor(extract(epoch FROM now()) * 1000)::bigint::text AS "nowMs"
     FROM event_outbox WHERE org_id = $1`,
    [orgId],
  );
  return { head: Number(meta.head), nowMs: Number(meta.nowMs) };
}

export async function readUnsentOutbox(query: Query, orgId: string, afterPosition: number, limit = replayPageSize): Promise<OutboxEvent[]> {
  const rows = await query<OutboxRow>(
    `SELECT event_id AS "eventId", position::text AS position, name, data, created_at AS "createdAt"
     FROM event_outbox WHERE org_id = $1 AND sent_at IS NULL AND position > $2
     ORDER BY event_outbox.position ASC LIMIT $3`,
    [orgId, afterPosition, limit],
  );
  return rows.map(toOutboxEvent);
}

export async function readReplayPage(
  query: Query,
  orgId: string,
  options: { name: EventName; afterPosition: number; floorMs: number; limit?: number },
): Promise<{ events: OutboxEvent[]; hasMore: boolean }> {
  const limit = options.limit ?? replayPageSize;
  const rows = await query<OutboxRow>(
    `SELECT event_id AS "eventId", position::text AS position, name, data, created_at AS "createdAt"
     FROM event_outbox
     WHERE org_id = $1 AND name = $2 AND position > $3 AND created_at >= to_timestamp($4::double precision / 1000.0)
     ORDER BY event_outbox.position ASC LIMIT $5`,
    [orgId, options.name, options.afterPosition, options.floorMs, limit + 1],
  );
  return { events: rows.slice(0, limit).map(toOutboxEvent), hasMore: rows.length > limit };
}

export async function planReplay(
  query: Query,
  orgId: string,
  options: { name: EventName; cursor?: string | null; maxAgeMs?: number; maxCap?: number },
): Promise<ReplayPlan | null> {
  const { head, nowMs } = await readOutboxHead(query, orgId);
  const retentionFloor = nowMs - eventRetentionMs;
  if (options.cursor === undefined || options.cursor === null) {
    return { startPos: head, head, nowMs, floorMs: retentionFloor, truncated: false };
  }
  const parsed = decodeEventCursor(options.cursor);
  if (!parsed) return null;
  if (parsed.position > head) {
    return { startPos: head, head, nowMs, floorMs: retentionFloor, truncated: true };
  }
  const floorMs = options.maxAgeMs !== undefined ? Math.max(retentionFloor, nowMs - options.maxAgeMs) : retentionFloor;
  const [skip] = await query<{ agePos: string | null; capPos: string | null }>(
    `SELECT
       (SELECT max(position)::text FROM event_outbox
        WHERE org_id = $1 AND name = $2 AND position > $3 AND created_at < to_timestamp($4::double precision / 1000.0)) AS "agePos",
       CASE WHEN $5::integer IS NULL THEN NULL ELSE (
         SELECT position::text FROM event_outbox
         WHERE org_id = $1 AND name = $2 AND position > $3 AND created_at >= to_timestamp($4::double precision / 1000.0)
         ORDER BY event_outbox.position DESC OFFSET $5 LIMIT 1) END AS "capPos"`,
    [orgId, options.name, parsed.position, floorMs, options.maxCap ?? null],
  );
  const [agePos, capPos] = [skip.agePos ? Number(skip.agePos) : 0, skip.capPos ? Number(skip.capPos) : 0];
  return {
    startPos: options.maxCap !== undefined ? Math.max(parsed.position, agePos, capPos) : parsed.position,
    head, nowMs, floorMs,
    truncated: parsed.timestampMs < floorMs || agePos > 0 || capPos > 0,
  };
}

export async function pollOutbox(
  query: Query,
  orgId: string,
  options: { name: EventName; cursor?: string | null; maxAgeMs?: number; maxEvents?: number },
): Promise<PollOutboxResult | null> {
  const plan = await planReplay(query, orgId, options);
  if (!plan) return null;
  if (options.cursor === undefined || options.cursor === null || plan.startPos >= plan.head) {
    return { events: [], cursor: encodeEventCursor(plan.head, plan.nowMs), head: plan.head, nowMs: plan.nowMs, truncated: plan.truncated, hasMore: false };
  }
  const { events, hasMore } = await readReplayPage(query, orgId, {
    name: options.name, afterPosition: plan.startPos, floorMs: plan.floorMs, limit: options.maxEvents ?? defaultPollMaxEvents,
  });
  const last = events.at(-1);
  const cursor = hasMore && last ? encodeEventCursor(last.position, Date.parse(last.timestamp)) : encodeEventCursor(plan.head, plan.nowMs);
  return { events, cursor, head: plan.head, nowMs: plan.nowMs, truncated: plan.truncated, hasMore };
}

export async function listRecentOutbox(
  query: Query,
  orgId: string,
  options: { name?: EventName; limit: number; beforePosition?: number },
): Promise<{ events: OutboxEvent[]; nextCursor: string | null }> {
  const rows = await query<OutboxRow>(
    `SELECT event_id AS "eventId", position::text AS position, name, data, created_at AS "createdAt"
     FROM event_outbox
     WHERE org_id = $1 AND created_at >= now() - interval '30 days'
       AND ($2::text IS NULL OR name = $2) AND ($3::bigint IS NULL OR position < $3)
     ORDER BY event_outbox.position DESC LIMIT $4`,
    [orgId, options.name ?? null, options.beforePosition ?? null, options.limit + 1],
  );
  const events = rows.slice(0, options.limit).map(toOutboxEvent);
  const last = rows.length > options.limit ? events.at(-1) : undefined;
  return { events, nextCursor: last ? String(last.position) : null };
}
