import { DurableObject } from "cloudflare:workers";
import { tenantUsageObjectName } from "../tenant";
import type { Tenant } from "../tenant";

export type UsageSnapshot = { month: string; used: number };
export type UsageCheckResult =
  | { allowed: true; month: string; used: number; limit: number; remaining: number }
  | { allowed: false; month: string; used: number; limit: number; remaining: number };

export function utcMonth(ms: number): string {
  return new Date(ms).toISOString().slice(0, 7);
}

// Always name the object from the verified company ID alone, never from tool input.
export function companyUsageFor(env: Env, tenant: Pick<Tenant, "orgId">): DurableObjectStub<CompanyUsage> {
  return env.COMPANY_USAGE.get(env.COMPANY_USAGE.idFromName(tenantUsageObjectName(tenant)));
}

// One SQLite-backed Durable Object per company, counting monthly tool calls one at a time.
export class CompanyUsage extends DurableObject<Env> {
  // Tests can replace this via runInDurableObject to verify month rollover without waiting.
  now = () => Date.now();

  private ensureSchema(): void {
    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS monthly_usage (
        month TEXT PRIMARY KEY,
        calls INTEGER NOT NULL CHECK (calls >= 0)
      );
    `);
  }

  private readCalls(month: string): number {
    this.ensureSchema();
    const [row] = [...this.ctx.storage.sql.exec<{ calls: number }>(
      "SELECT calls FROM monthly_usage WHERE month = ?",
      month,
    )];
    return row?.calls ?? 0;
  }

  // Read-only view of the company's calls in the current UTC month.
  getUsage(): UsageSnapshot {
    const month = utcMonth(this.now());
    return { month, used: this.readCalls(month) };
  }

  // Synchronous SQLite serializes simultaneous calls in the single-threaded DO so a burst cannot pass the limit.
  checkAndRecord(monthlyLimit: number, cost = 1): UsageCheckResult {
    this.ensureSchema();
    const month = utcMonth(this.now());
    // Drop earlier months on rollover so storage never grows unbounded.
    this.ctx.storage.sql.exec("DELETE FROM monthly_usage WHERE month < ?", month);
    const used = this.readCalls(month);
    if (used + cost > monthlyLimit) {
      return { allowed: false, month, used, limit: monthlyLimit, remaining: Math.max(0, monthlyLimit - used) };
    }
    const next = used + cost;
    this.ctx.storage.sql.exec(
      "INSERT INTO monthly_usage (month, calls) VALUES (?, ?) ON CONFLICT(month) DO UPDATE SET calls = excluded.calls",
      month,
      next,
    );
    return { allowed: true, month, used: next, limit: monthlyLimit, remaining: Math.max(0, monthlyLimit - next) };
  }
}
