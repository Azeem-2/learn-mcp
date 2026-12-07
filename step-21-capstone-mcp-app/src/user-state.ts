import { DurableObject } from "cloudflare:workers";
import { tenantObjectName } from "./tenant";
import type { Tenant } from "./tenant";

export const writeRateLimit = 20;
export const readRateLimit = 120;
export const rateWindowMs = 60_000;
export const draftTtlMs = 24 * 60 * 60 * 1000;
export const maxDraftItems = 25;
export const maxDraftItemQuantity = 10_000;

export type DraftItem = { productId: number; quantity: number };
export type DraftSnapshot = {
  supplierId: number | null;
  locationId: number | null;
  notes: string | null;
  items: DraftItem[];
  submitting: boolean;
};
export type AddToDraftInput = {
  supplierId?: number;
  locationId?: number;
  notes?: string;
  items?: DraftItem[];
  replace?: boolean;
};
export type AddToDraftResult = { ok: true; draft: DraftSnapshot } | { ok: false; reason: string };
export type BeginSubmitResult =
  | { status: "ready"; draftId: string; supplierId: number; locationId: number | null; notes: string | null; items: DraftItem[] }
  | { status: "empty" | "missing_supplier" | "missing_items" };
export type RateLimitResult = { allowed: true } | { allowed: false; retryAfterSeconds: number };

type DraftRow = {
  draft_id: string;
  supplier_id: number | null;
  location_id: number | null;
  notes: string | null;
  submitting: number;
  updated_at: number;
};

// Always name the object from the verified company and user IDs, never from tool input.
export function userStateFor(env: Env, tenant: Pick<Tenant, "orgId" | "userId">): DurableObjectStub<UserState> {
  return env.USER_STATE.get(env.USER_STATE.idFromName(tenantObjectName(tenant)));
}

// One SQLite-backed Durable Object per person per company, holding their PO draft, rate limits and spent confirmations.
export class UserState extends DurableObject<Env> {
  // Tests can replace this via runInDurableObject instead of sleeping.
  now = () => Date.now();
  // Kept in single-threaded DO memory so read-only callers never allocate SQLite storage for a 60s window.
  private readCalls: number[] = [];

  private hasTable(name: string): boolean {
    return [...this.ctx.storage.sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?", name)].length > 0;
  }

  private ensureSchema(): void {
    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS po_draft (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        draft_id TEXT NOT NULL,
        supplier_id INTEGER,
        location_id INTEGER,
        notes TEXT,
        submitting INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS po_draft_items (
        product_id INTEGER PRIMARY KEY,
        quantity INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS write_calls (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        called_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS spent_confirmations (
        id TEXT PRIMARY KEY,
        expires_at INTEGER NOT NULL
      );
    `);
  }

  private readDraftRow(): DraftRow | undefined {
    if (!this.hasTable("po_draft")) return undefined;
    const [row] = [...this.ctx.storage.sql.exec<DraftRow>(
      "SELECT draft_id, supplier_id, location_id, notes, submitting, updated_at FROM po_draft WHERE id = 1",
    )];
    return row;
  }

  private readItems(): DraftItem[] {
    if (!this.hasTable("po_draft_items")) return [];
    return [...this.ctx.storage.sql.exec<DraftItem>(
      "SELECT product_id AS productId, quantity FROM po_draft_items ORDER BY product_id ASC",
    )];
  }

  private deleteDraftRows(): void {
    this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec("DELETE FROM po_draft_items");
      this.ctx.storage.sql.exec("DELETE FROM po_draft");
    });
  }

  // Synchronous SQLite keeps simultaneous write-tool calls strictly serialized, so none can slip past 20/min.
  checkWriteRateLimit(): RateLimitResult {
    this.ensureSchema();
    const now = this.now();
    this.ctx.storage.sql.exec("DELETE FROM write_calls WHERE called_at <= ?", now - rateWindowMs);
    const rows = [...this.ctx.storage.sql.exec<{ called_at: number }>("SELECT called_at FROM write_calls ORDER BY called_at ASC, id ASC")];
    if (rows.length >= writeRateLimit) {
      const waitMs = Math.max(1, rows[0].called_at + rateWindowMs - now);
      return { allowed: false, retryAfterSeconds: Math.ceil(waitMs / 1000) };
    }
    this.ctx.storage.sql.exec("INSERT INTO write_calls (called_at) VALUES (?)", now);
    return { allowed: true };
  }

  // Enforces 120 read calls per minute per user inside the single-threaded Durable Object.
  checkReadRateLimit(): RateLimitResult {
    const now = this.now();
    const cutoff = now - rateWindowMs;
    this.readCalls = this.readCalls.filter((at) => at > cutoff);
    if (this.readCalls.length >= readRateLimit) {
      const waitMs = Math.max(1, this.readCalls[0] + rateWindowMs - now);
      return { allowed: false, retryAfterSeconds: Math.ceil(waitMs / 1000) };
    }
    this.readCalls.push(now);
    return { allowed: true };
  }

  // Records a confirmation state ID before a destructive action runs so it can never be replayed.
  spendConfirmation(id: string, expiresAtMs: number): boolean {
    this.ensureSchema();
    const now = this.now();
    this.ctx.storage.sql.exec("DELETE FROM spent_confirmations WHERE expires_at <= ?", now);
    const existing = [...this.ctx.storage.sql.exec<{ id: string }>("SELECT id FROM spent_confirmations WHERE id = ?", id)];
    if (existing.length > 0) return false;
    this.ctx.storage.sql.exec("INSERT INTO spent_confirmations (id, expires_at) VALUES (?, ?)", id, expiresAtMs);
    return true;
  }

  getDraft(): DraftSnapshot | null {
    const row = this.readDraftRow();
    if (!row) return null;
    return {
      supplierId: row.supplier_id,
      locationId: row.location_id,
      notes: row.notes,
      items: this.readItems(),
      submitting: row.submitting === 1,
    };
  }

  async addToDraft(input: AddToDraftInput): Promise<AddToDraftResult> {
    const row = this.readDraftRow();
    if (row?.submitting === 1) {
      return {
        ok: false,
        reason: "This purchase-order draft is currently being submitted and cannot be changed. Call submit_po_draft again to confirm it.",
      };
    }

    const nextItems = input.replace
      ? new Map<number, number>()
      : new Map(this.readItems().map(({ productId, quantity }) => [productId, quantity]));
    for (const { productId, quantity } of input.items ?? []) {
      if (quantity === 0) {
        nextItems.delete(productId);
        continue;
      }
      const combined = (nextItems.get(productId) ?? 0) + quantity;
      if (combined > maxDraftItemQuantity) {
        return { ok: false, reason: `Quantity for product ${productId} cannot exceed ${maxDraftItemQuantity}.` };
      }
      nextItems.set(productId, combined);
    }
    if (nextItems.size > maxDraftItems) {
      return { ok: false, reason: `A purchase-order draft can hold at most ${maxDraftItems} different products.` };
    }

    const nextSupplierId = input.supplierId ?? row?.supplier_id ?? null;
    const nextLocationId = input.locationId ?? row?.location_id ?? null;
    const nextNotes = input.notes !== undefined
      ? input.notes
      : (input.replace && input.supplierId !== undefined ? null : (row?.notes ?? null));
    const items = [...nextItems.entries()]
      .sort(([a], [b]) => a - b)
      .map(([productId, quantity]) => ({ productId, quantity }));

    if (nextSupplierId === null && nextLocationId === null && nextNotes === null && items.length === 0) {
      if (row) {
        this.deleteDraftRows();
        await this.ctx.storage.deleteAlarm();
      }
      return { ok: true, draft: { supplierId: null, locationId: null, notes: null, items: [], submitting: false } };
    }

    this.ensureSchema();
    const now = this.now();
    const draftId = row?.draft_id ?? crypto.randomUUID();
    this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec(
        "INSERT OR REPLACE INTO po_draft (id, draft_id, supplier_id, location_id, notes, submitting, updated_at) VALUES (1, ?, ?, ?, ?, 0, ?)",
        draftId,
        nextSupplierId,
        nextLocationId,
        nextNotes,
        now,
      );
      this.ctx.storage.sql.exec("DELETE FROM po_draft_items");
      for (const { productId, quantity } of items) {
        this.ctx.storage.sql.exec("INSERT INTO po_draft_items (product_id, quantity) VALUES (?, ?)", productId, quantity);
      }
    });
    await this.ctx.storage.setAlarm(now + draftTtlMs);
    return {
      ok: true,
      draft: { supplierId: nextSupplierId, locationId: nextLocationId, notes: nextNotes, items, submitting: false },
    };
  }

  async clearDraft(): Promise<boolean> {
    if (!this.readDraftRow()) return false;
    this.deleteDraftRows();
    await this.ctx.storage.deleteAlarm();
    return true;
  }

  // Marks the draft as submitting before Postgres insert so edits are blocked and retries reuse the same draftId.
  beginSubmit(): BeginSubmitResult {
    const row = this.readDraftRow();
    if (!row) return { status: "empty" };
    if (row.supplier_id === null) return { status: "missing_supplier" };
    const items = this.readItems();
    if (items.length === 0) return { status: "missing_items" };
    this.ctx.storage.sql.exec("UPDATE po_draft SET submitting = 1 WHERE id = 1");
    return {
      status: "ready",
      draftId: row.draft_id,
      supplierId: row.supplier_id,
      locationId: row.location_id,
      notes: row.notes,
      items,
    };
  }

  // Called only on a clean refusal (missing supplier, location, or supplier price) so the user can fix the draft.
  cancelSubmit(draftId: string): void {
    if (!this.hasTable("po_draft")) return;
    this.ctx.storage.sql.exec("UPDATE po_draft SET submitting = 0 WHERE id = 1 AND draft_id = ?", draftId);
  }

  // Called only after the PO is committed in Postgres. Checks draftId so a late call never clears a newer draft.
  async finishSubmit(draftId: string): Promise<void> {
    const row = this.readDraftRow();
    if (!row || row.draft_id !== draftId) return;
    this.deleteDraftRows();
    await this.ctx.storage.deleteAlarm();
  }

  async alarm(): Promise<void> {
    const now = this.now();
    let draftStillActive = false;

    const row = this.readDraftRow();
    if (row) {
      if (now - row.updated_at >= draftTtlMs) {
        this.deleteDraftRows();
      } else {
        draftStillActive = true;
        await this.ctx.storage.setAlarm(row.updated_at + draftTtlMs);
      }
    }

    let activeWrites = 0;
    let nextWakeAt: number | null = null;
    if (this.hasTable("write_calls")) {
      this.ctx.storage.sql.exec("DELETE FROM write_calls WHERE called_at <= ?", now - rateWindowMs);
      const [count] = [...this.ctx.storage.sql.exec<{ n: number }>("SELECT count(*) AS n FROM write_calls")];
      activeWrites = count?.n ?? 0;
      if (activeWrites > 0) {
        const [latest] = [...this.ctx.storage.sql.exec<{ called_at: number }>("SELECT max(called_at) AS called_at FROM write_calls")];
        if (latest?.called_at !== undefined) nextWakeAt = latest.called_at + rateWindowMs;
      }
    }

    let activeConfirmations = 0;
    if (this.hasTable("spent_confirmations")) {
      this.ctx.storage.sql.exec("DELETE FROM spent_confirmations WHERE expires_at <= ?", now);
      const [count] = [...this.ctx.storage.sql.exec<{ n: number }>("SELECT count(*) AS n FROM spent_confirmations")];
      activeConfirmations = count?.n ?? 0;
      if (activeConfirmations > 0) {
        const [latest] = [...this.ctx.storage.sql.exec<{ expires_at: number }>("SELECT max(expires_at) AS expires_at FROM spent_confirmations")];
        if (latest?.expires_at !== undefined) nextWakeAt = nextWakeAt === null ? latest.expires_at : Math.max(nextWakeAt, latest.expires_at);
      }
    }

    if (!draftStillActive && activeWrites === 0 && activeConfirmations === 0) {
      this.readCalls = [];
      await this.ctx.storage.deleteAll();
    } else if (!draftStillActive && nextWakeAt !== null) {
      await this.ctx.storage.setAlarm(nextWakeAt);
    }
  }
}
