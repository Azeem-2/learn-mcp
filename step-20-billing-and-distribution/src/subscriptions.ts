import { DurableObject } from "cloudflare:workers";
import { encodeEventCursor } from "./events";
import type { EventName } from "./events";
import { tenantCompanyObjectName } from "./tenant";
import type { Tenant } from "./tenant";
import type { DeliveryErrorReason } from "./webhook-url";

export const maxSubscriptionsPerUser = 10;
export const minSubscriptionTtlMs = 60_000;
export const defaultSubscriptionTtlMs = 3_600_000;
export const maxFiniteSubscriptionTtlMs = 24 * 60 * 60 * 1000;
export const secretRotationGraceMs = 5 * 60 * 1000;
export const verificationCacheTtlMs = 24 * 60 * 60 * 1000;
const deliveredRetentionMs = 7 * 24 * 60 * 60 * 1000;

export type DeliveryStatus = { active: boolean; lastDeliveryAt: string | null; lastError: DeliveryErrorReason | null; failedSince?: string };
export type SubscriberRecord = { id: string; userId: string; url: string; secret: string };
export type UpsertSubscriptionInput = {
  id: string; userId: string; url: string; name: EventName; argsJson: string;
  secret: string; ttlMs?: number | null; watermarkPos: number; watermarkTs: number; verifiedNow: boolean;
};
export type UpsertSubscriptionResult =
  | { ok: false; reason: "limit" }
  | { ok: true; id: string; isRefresh: boolean; refreshBefore: string | null; watermarkPos: number; cursor: string; deliveryStatus?: DeliveryStatus };
export type PreparedDelivery =
  | { status: "skip" | "already_delivered" }
  | { status: "ready"; url: string; secrets: string[]; cursor: string };

type SubscriptionRow = {
  id: string; user_id: string; url: string; name: EventName; args_json: string; secret: string;
  prev_secret: string | null; prev_secret_until: number | null; expires_at: number | null;
  watermark_pos: number; watermark_ts: number; synced: number;
  last_delivery_at: string | null; last_error: DeliveryErrorReason | null; failed_since: string | null;
};

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
}

// Deterministic routing handle over (company, user, callback URL, event name, canonical arguments).
export async function deriveSubscriptionId(orgId: string, userId: string, url: string, name: string, argsJson: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${orgId}\0${userId}\0${url}\0${name}\0${argsJson}`)));
  return `sub_${Array.from(digest.slice(0, 8), (b) => b.toString(16).padStart(2, "0")).join("")}`;
}

export function eventSubscriptionsFor(env: Env, tenant: Pick<Tenant, "orgId">): DurableObjectStub<EventSubscriptions> {
  return env.EVENT_SUBSCRIPTIONS.get(env.EVENT_SUBSCRIPTIONS.idFromName(tenantCompanyObjectName(tenant, "events")));
}

// One Durable Object per company instead of one per user (like UserState). A company-wide event
// (order.created or sales.threshold_reached) finds every subscriber in one lookup without scanning
// every member's object. The trade-off is shared throughput/storage across the company, so every
// method still scopes identity, quotas and unsubscribes by userId.
export class EventSubscriptions extends DurableObject<Env> {
  now = () => Date.now();

  private all<T extends Record<string, SqlStorageValue>>(query: string, ...args: unknown[]): T[] {
    return [...this.ctx.storage.sql.exec<T>(query, ...args)];
  }
  private one<T extends Record<string, SqlStorageValue>>(query: string, ...args: unknown[]): T | undefined {
    return this.all<T>(query, ...args)[0];
  }

  private ensureSchema(): void {
    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS subscriptions (
        id TEXT PRIMARY KEY, user_id TEXT NOT NULL, url TEXT NOT NULL, name TEXT NOT NULL, args_json TEXT NOT NULL,
        secret TEXT NOT NULL, prev_secret TEXT, prev_secret_until INTEGER, expires_at INTEGER,
        watermark_pos INTEGER NOT NULL, watermark_ts INTEGER NOT NULL, synced INTEGER NOT NULL DEFAULT 1,
        last_delivery_at TEXT, last_error TEXT, failed_since TEXT,
        UNIQUE (user_id, url, name, args_json)
      );
      CREATE TABLE IF NOT EXISTS verified_urls (user_id TEXT NOT NULL, url TEXT NOT NULL, verified_at INTEGER NOT NULL, PRIMARY KEY (user_id, url));
      CREATE TABLE IF NOT EXISTS in_flight (subscription_id TEXT NOT NULL, event_id TEXT NOT NULL, position INTEGER NOT NULL, PRIMARY KEY (subscription_id, event_id));
      CREATE TABLE IF NOT EXISTS delivered_events (subscription_id TEXT NOT NULL, event_id TEXT NOT NULL, delivered_at INTEGER NOT NULL, PRIMARY KEY (subscription_id, event_id));
    `);
  }

  private pruneExpired(now: number): void {
    this.ensureSchema();
    for (const { id } of this.all<{ id: string }>("SELECT id FROM subscriptions WHERE expires_at IS NOT NULL AND expires_at <= ?", now)) {
      this.deleteRowsFor(id);
    }
    this.ctx.storage.sql.exec("DELETE FROM verified_urls WHERE verified_at <= ?", now - verificationCacheTtlMs);
    this.ctx.storage.sql.exec("DELETE FROM delivered_events WHERE delivered_at <= ?", now - deliveredRetentionMs);
  }

  private deleteRowsFor(id: string): void {
    this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec("DELETE FROM in_flight WHERE subscription_id = ?", id);
      this.ctx.storage.sql.exec("DELETE FROM delivered_events WHERE subscription_id = ?", id);
      this.ctx.storage.sql.exec("DELETE FROM subscriptions WHERE id = ?", id);
    });
  }

  private async syncAlarm(): Promise<void> {
    const nextSub = this.one<{ at: number | null }>("SELECT min(expires_at) AS at FROM subscriptions WHERE expires_at IS NOT NULL")?.at;
    const nextVerified = this.one<{ at: number | null }>("SELECT min(verified_at) + ? AS at FROM verified_urls", verificationCacheTtlMs)?.at;
    const candidates = [nextSub, nextVerified].filter((at): at is number => at !== null && at !== undefined);
    if (candidates.length > 0) await this.ctx.storage.setAlarm(Math.min(...candidates));
    else await this.ctx.storage.deleteAlarm();
  }

  private nextWatermark(sub: SubscriptionRow, pos: number, ts: number) {
    if (sub.synced === 0) return { pos: sub.watermark_pos, ts: sub.watermark_ts };
    const earlier = this.one<{ n: number }>("SELECT count(*) AS n FROM in_flight WHERE subscription_id = ? AND position < ?", sub.id, pos)?.n ?? 0;
    return earlier > 0 ? { pos: sub.watermark_pos, ts: sub.watermark_ts } : { pos: Math.max(sub.watermark_pos, pos), ts: Math.max(sub.watermark_ts, ts) };
  }

  private trackEvent(subId: string, watermarkPos: number, eventId: string, position: number): boolean {
    if (position <= watermarkPos) return false;
    if (this.one("SELECT 1 FROM delivered_events WHERE subscription_id = ? AND event_id = ?", subId, eventId)) return false;
    this.ctx.storage.sql.exec("INSERT OR IGNORE INTO in_flight (subscription_id, event_id, position) VALUES (?, ?, ?)", subId, eventId, position);
    return true;
  }

  checkSubscribe(userId: string, url: string, id: string): { exists: boolean; count: number; verified: boolean } {
    this.pruneExpired(this.now());
    const exists = Boolean(this.one("SELECT 1 FROM subscriptions WHERE id = ? AND user_id = ?", id, userId));
    return {
      exists,
      count: this.one<{ n: number }>("SELECT count(*) AS n FROM subscriptions WHERE user_id = ?", userId)?.n ?? 0,
      verified: exists || Boolean(this.one("SELECT 1 FROM verified_urls WHERE user_id = ? AND url = ?", userId, url)),
    };
  }

  async upsertSubscription(input: UpsertSubscriptionInput): Promise<UpsertSubscriptionResult> {
    const now = this.now();
    this.pruneExpired(now);
    const existing = this.one<SubscriptionRow>("SELECT * FROM subscriptions WHERE id = ? AND user_id = ?", input.id, input.userId);
    if (!existing && (this.one<{ n: number }>("SELECT count(*) AS n FROM subscriptions WHERE user_id = ?", input.userId)?.n ?? 0) >= maxSubscriptionsPerUser) {
      return { ok: false, reason: "limit" };
    }
    const expiresAt = input.ttlMs === null ? null
      : now + (input.ttlMs === undefined ? defaultSubscriptionTtlMs : Math.min(maxFiniteSubscriptionTtlMs, Math.max(minSubscriptionTtlMs, input.ttlMs)));
    if (input.verifiedNow) {
      this.ctx.storage.sql.exec("INSERT OR REPLACE INTO verified_urls (user_id, url, verified_at) VALUES (?, ?, ?)", input.userId, input.url, now);
    }

    let wm = { pos: input.watermarkPos, ts: input.watermarkTs };
    let deliveryStatus: DeliveryStatus | undefined;
    if (existing) {
      deliveryStatus = {
        active: true, lastDeliveryAt: existing.last_delivery_at, lastError: existing.last_error,
        ...(existing.failed_since ? { failedSince: existing.failed_since } : {}),
      };
      wm = { pos: existing.watermark_pos, ts: existing.watermark_ts };
      const rotated = input.secret !== existing.secret;
      this.ctx.storage.sql.exec(
        "UPDATE subscriptions SET secret = ?, prev_secret = ?, prev_secret_until = ?, expires_at = ? WHERE id = ?",
        input.secret, rotated ? existing.secret : existing.prev_secret,
        rotated ? now + secretRotationGraceMs : existing.prev_secret_until, expiresAt, existing.id,
      );
    } else {
      this.ctx.storage.sql.exec(
        `INSERT INTO subscriptions (id, user_id, url, name, args_json, secret, expires_at, watermark_pos, watermark_ts, synced)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`,
        input.id, input.userId, input.url, input.name, input.argsJson, input.secret, expiresAt, wm.pos, wm.ts,
      );
    }
    await this.syncAlarm();
    return {
      ok: true, id: input.id, isRefresh: Boolean(existing),
      refreshBefore: expiresAt === null ? null : new Date(expiresAt).toISOString(),
      watermarkPos: wm.pos, cursor: encodeEventCursor(wm.pos, wm.ts), ...(deliveryStatus ? { deliveryStatus } : {}),
    };
  }

  async unsubscribe(id: string, userId: string): Promise<boolean> {
    this.pruneExpired(this.now());
    if (!this.one("SELECT 1 FROM subscriptions WHERE id = ? AND user_id = ?", id, userId)) return false;
    this.deleteRowsFor(id);
    await this.syncAlarm();
    return true;
  }

  listMatching(name: EventName): SubscriberRecord[] {
    this.pruneExpired(this.now());
    return this.all<SubscriberRecord>("SELECT id, user_id AS userId, url, secret FROM subscriptions WHERE name = ?", name);
  }

  // Atomically registers a position-ordered batch of events as in flight for matching subscriptions (or one subscription).
  registerEvents(
    events: { eventId: string; position: number; name: EventName }[],
    only?: { id: string; userId: string },
  ): { eventId: string; subscribers: SubscriberRecord[] }[] {
    if (events.length === 0) return [];
    this.pruneExpired(this.now());
    return this.ctx.storage.transactionSync(() => {
      const byName = new Map<EventName, (SubscriberRecord & { watermarkPos: number })[]>();
      const matchesFor = (name: EventName) => {
        let list = byName.get(name);
        if (!list) {
          list = only
            ? this.all<SubscriberRecord & { watermarkPos: number }>(
                "SELECT id, user_id AS userId, url, secret, watermark_pos AS watermarkPos FROM subscriptions WHERE id = ? AND user_id = ? AND name = ?",
                only.id, only.userId, name,
              )
            : this.all<SubscriberRecord & { watermarkPos: number }>(
                "SELECT id, user_id AS userId, url, secret, watermark_pos AS watermarkPos FROM subscriptions WHERE name = ?", name,
              );
          byName.set(name, list);
        }
        return list;
      };
      return events.map(({ eventId, position, name }) => ({
        eventId,
        subscribers: matchesFor(name)
          .filter((sub) => this.trackEvent(sub.id, sub.watermarkPos, eventId, position))
          .map(({ id, userId, url, secret }) => ({ id, userId, url, secret })),
      }));
    });
  }

  finishSync(id: string, userId: string, head: number, nowMs: number): string | null {
    this.pruneExpired(this.now());
    return this.ctx.storage.transactionSync(() => {
      const sub = this.one<SubscriptionRow>("SELECT * FROM subscriptions WHERE id = ? AND user_id = ?", id, userId);
      if (!sub) return null;
      const pending = this.one<{ n: number }>("SELECT count(*) AS n FROM in_flight WHERE subscription_id = ?", id)?.n ?? 0;
      const wm = pending > 0
        ? { pos: sub.watermark_pos, ts: sub.watermark_ts }
        : { pos: Math.max(sub.watermark_pos, head), ts: Math.max(sub.watermark_ts, nowMs) };
      this.ctx.storage.sql.exec("UPDATE subscriptions SET synced = 1, watermark_pos = ?, watermark_ts = ? WHERE id = ?", wm.pos, wm.ts, id);
      return encodeEventCursor(wm.pos, wm.ts);
    });
  }

  async removeById(id: string): Promise<SubscriberRecord | null> {
    this.pruneExpired(this.now());
    const row = this.one<SubscriberRecord>("SELECT id, user_id AS userId, url, secret FROM subscriptions WHERE id = ?", id);
    if (!row) return null;
    this.deleteRowsFor(id);
    await this.syncAlarm();
    return row;
  }

  prepareDelivery(id: string, userId: string, eventId: string, position: number, eventTsMs: number): PreparedDelivery {
    const now = this.now();
    this.pruneExpired(now);
    const sub = this.one<SubscriptionRow>("SELECT * FROM subscriptions WHERE id = ? AND user_id = ?", id, userId);
    if (!sub) return { status: "skip" };
    if (this.one("SELECT 1 FROM delivered_events WHERE subscription_id = ? AND event_id = ?", id, eventId)) return { status: "already_delivered" };
    this.ctx.storage.sql.exec("INSERT OR IGNORE INTO in_flight (subscription_id, event_id, position) VALUES (?, ?, ?)", id, eventId, position);
    const wm = this.nextWatermark(sub, position, eventTsMs);
    const secrets = [sub.secret];
    if (sub.prev_secret && sub.prev_secret_until !== null && sub.prev_secret_until > now) secrets.push(sub.prev_secret);
    return { status: "ready", url: sub.url, secrets, cursor: encodeEventCursor(wm.pos, wm.ts) };
  }

  recordDeliveryOutcome(
    id: string, eventId: string, position: number,
    outcome: { ok: true; at: string; eventTsMs: number } | { ok: false; reason?: DeliveryErrorReason; abandon: boolean; at: string },
  ): void {
    const now = this.now();
    this.ensureSchema();
    const sub = this.one<SubscriptionRow>("SELECT * FROM subscriptions WHERE id = ?", id);
    if (!sub) return;
    this.ctx.storage.transactionSync(() => {
      if (outcome.ok || outcome.abandon) {
        this.ctx.storage.sql.exec("DELETE FROM in_flight WHERE subscription_id = ? AND event_id = ?", id, eventId);
        this.ctx.storage.sql.exec("INSERT OR IGNORE INTO delivered_events (subscription_id, event_id, delivered_at) VALUES (?, ?, ?)", id, eventId, now);
      }
      const wm = outcome.ok
        ? this.nextWatermark(sub, position, outcome.eventTsMs)
        : outcome.abandon ? this.nextWatermark(sub, position, now) : { pos: sub.watermark_pos, ts: sub.watermark_ts };
      if (outcome.ok) {
        this.ctx.storage.sql.exec(
          "UPDATE subscriptions SET watermark_pos = ?, watermark_ts = ?, last_delivery_at = ?, last_error = NULL, failed_since = NULL WHERE id = ?",
          wm.pos, wm.ts, outcome.at, id,
        );
      } else {
        this.ctx.storage.sql.exec(
          "UPDATE subscriptions SET watermark_pos = ?, watermark_ts = ?, last_error = ?, failed_since = coalesce(failed_since, ?) WHERE id = ?",
          wm.pos, wm.ts, outcome.reason ?? sub.last_error, outcome.at, id,
        );
      }
    });
  }

  async alarm(): Promise<void> {
    this.pruneExpired(this.now());
    const subs = this.one<{ n: number }>("SELECT count(*) AS n FROM subscriptions")?.n ?? 0;
    const verified = this.one<{ n: number }>("SELECT count(*) AS n FROM verified_urls")?.n ?? 0;
    if (subs === 0 && verified === 0) await this.ctx.storage.deleteAll();
    else await this.syncAlarm();
  }
}
