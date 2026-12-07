// Pure config parsing, JWT claim decoding, and cross-tenant comparison for scripts/check-staging-isolation.ts.

export type StagingIsolationConfig = {
  stagingMcpUrl: string;
  tokenA: string;
  tokenB: string;
};

export type StagingConfigResult =
  | { ok: true; config: StagingIsolationConfig }
  | { ok: false; missing: string[]; invalid?: string };

export type TokenClaims = { orgId: string; userId: string };
export type StockSummary = { productId: number; sku: string; name: string };
export type SupplierSummary = { supplierId: number; name: string };
export type PoSummary = { poId: number; supplierName: string };
export type MemberSummary = { name: string; email: string; role: string };
export type DraftLine = { productId: number; quantity: number; name: string | null };
export type AuditSummary = { actor: string; tool: string; result: string; requestId: string };
export type CrossPoCheck = { poId: number; found: boolean; supplierName: string | null; raw: string };

export type TenantSnapshot = {
  label: string;
  orgId: string;
  userId: string;
  companies: { name: string; connected: boolean }[];
  stock: StockSummary[];
  suppliers: SupplierSummary[];
  purchaseOrders: PoSummary[];
  crossPoChecks: CrossPoCheck[];
  members: MemberSummary[];
  draftExpected: { productId: number; quantity: number } | null;
  draftItems: DraftLine[];
  draftCleared: boolean;
  skills: string[];
  companyPlaybook: string | null;
  auditEntries: AuditSummary[];
  rawResponses: Record<string, string>;
};

const requiredEnvKeys = ["STAGING_MCP_URL", "STAGING_TOKEN", "STAGING_TOKEN_B"] as const;

export function readStagingIsolationConfig(env: Record<string, string | undefined>): StagingConfigResult {
  const missing = requiredEnvKeys.filter((key) => !env[key]?.trim());
  if (missing.length > 0) return { ok: false, missing: [...missing] };
  const stagingMcpUrl = env.STAGING_MCP_URL!.trim();
  try {
    const parsed = new URL(stagingMcpUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return { ok: false, missing: [], invalid: "STAGING_MCP_URL must use http or https." };
    }
  } catch {
    return { ok: false, missing: [], invalid: "STAGING_MCP_URL is not a valid URL." };
  }
  return {
    ok: true,
    config: {
      stagingMcpUrl,
      tokenA: env.STAGING_TOKEN!.trim(),
      tokenB: env.STAGING_TOKEN_B!.trim(),
    },
  };
}

// Decodes JWT payload claims locally so the check knows each token's org_id and sub without logging secrets.
export function decodeTokenClaims(token: string): TokenClaims | null {
  const parts = token.split(".");
  if (parts.length !== 3 || !parts[1]) return null;
  try {
    const base64 = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    const padded = base64 + "=".repeat((4 - (base64.length % 4)) % 4);
    const payload = JSON.parse(atob(padded)) as Record<string, unknown>;
    if (typeof payload.org_id !== "string" || !payload.org_id.trim()) return null;
    if (typeof payload.sub !== "string" || !payload.sub.trim()) return null;
    return { orgId: payload.org_id, userId: payload.sub };
  } catch {
    return null;
  }
}

const norm = (value: string) => value.trim().toLowerCase();

function exclusiveValues(owner: readonly string[], other: readonly string[]): Set<string> {
  const otherSet = new Set(other.map(norm));
  return new Set(owner.map(norm).filter((v) => v && !otherSet.has(v)));
}

function overlap(left: Iterable<string>, right: ReadonlySet<string>): string[] {
  const found: string[] = [];
  for (const item of left) if (right.has(item)) found.push(item);
  return [...new Set(found)];
}

function checkDirection(viewer: TenantSnapshot, other: TenantSnapshot, sameUser: boolean, errors: string[]) {
  for (const [surface, raw] of Object.entries(viewer.rawResponses)) {
    if (raw.includes(other.orgId)) errors.push(`${viewer.label} response for ${surface} leaked ${other.label}'s company ID.`);
    if (!sameUser && raw.includes(other.userId)) {
      errors.push(`${viewer.label} response for ${surface} leaked ${other.label}'s user ID.`);
    }
  }

  const otherSuppliers = exclusiveValues(other.suppliers.map((s) => s.name), viewer.suppliers.map((s) => s.name));

  for (const po of viewer.purchaseOrders) {
    if (otherSuppliers.has(norm(po.supplierName))) {
      errors.push(`${viewer.label} list_purchase_orders saw ${other.label}'s PO #${po.poId} (${po.supplierName}).`);
    }
  }
  for (const check of viewer.crossPoChecks) {
    if (check.found && check.supplierName && otherSuppliers.has(norm(check.supplierName))) {
      errors.push(`${viewer.label} get_purchase_order(${check.poId}) returned ${other.label}'s supplier "${check.supplierName}".`);
    }
  }

  if (!viewer.draftExpected) {
    errors.push(`${viewer.label} did not add a temporary draft line to verify draft isolation.`);
  } else {
    const expected = viewer.draftExpected;
    const sawOwn = viewer.draftItems.some((item) => item.productId === expected.productId && item.quantity === expected.quantity);
    if (!sawOwn) errors.push(`${viewer.label} view_po_draft did not contain its own temporary line.`);
    if (other.draftExpected && (other.draftExpected.productId !== expected.productId || other.draftExpected.quantity !== expected.quantity)) {
      const sawOther = viewer.draftItems.some(
        (item) => item.productId === other.draftExpected!.productId && item.quantity === other.draftExpected!.quantity,
      );
      if (sawOther) errors.push(`${viewer.label} view_po_draft leaked ${other.label}'s temporary draft line.`);
    }
  }
  if (!viewer.draftCleared) errors.push(`${viewer.label} failed to remove its temporary draft line.`);

  if (!sameUser && viewer.auditEntries.some((entry) => entry.actor === other.userId)) {
    errors.push(`${viewer.label} audit log contained rows for ${other.label}'s user.`);
  }
}

export function compareTenantSnapshots(a: TenantSnapshot, b: TenantSnapshot): string[] {
  const errors: string[] = [];
  if (a.orgId === b.orgId) {
    return ["Both tokens belong to the same company; provide tokens for two different companies."];
  }

  const nonEmptyChecks: [string, readonly unknown[], readonly unknown[]][] = [
    ["companies", a.companies, b.companies],
    ["stock", a.stock, b.stock],
    ["suppliers", a.suppliers, b.suppliers],
    ["purchase orders", a.purchaseOrders, b.purchaseOrders],
    ["company members", a.members, b.members],
    ["skills", a.skills, b.skills],
    ["audit log entries", a.auditEntries, b.auditEntries],
  ];
  for (const [name, left, right] of nonEmptyChecks) {
    if (left.length === 0 && right.length === 0) {
      errors.push(`Nothing to compare: ${name} is empty on both ${a.label} and ${b.label}.`);
    }
  }

  const sameUser = a.userId === b.userId;
  checkDirection(a, b, sameUser, errors);
  checkDirection(b, a, sameUser, errors);

  const skuOverlap = overlap(a.stock.map((s) => norm(s.sku)), new Set(b.stock.map((s) => norm(s.sku))));
  if (skuOverlap.length > 0) errors.push(`Shared SKU(s) across companies: ${skuOverlap.join(", ")}.`);

  const memberOverlap = overlap(a.members.map((m) => norm(m.email)), new Set(b.members.map((m) => norm(m.email))));
  if (memberOverlap.length > 0) errors.push(`Shared member email(s) across companies: ${memberOverlap.join(", ")}.`);

  const auditOverlap = overlap(a.auditEntries.map((e) => e.requestId), new Set(b.auditEntries.map((e) => e.requestId)));
  if (auditOverlap.length > 0) errors.push(`Shared audit requestId(s) across companies: ${auditOverlap.join(", ")}.`);

  if (a.companyPlaybook === null && b.companyPlaybook === null) {
    errors.push("Nothing to compare: neither company has a company-playbook skill configured on staging.");
  } else if (a.companyPlaybook !== null && b.companyPlaybook !== null && a.companyPlaybook.trim() === b.companyPlaybook.trim()) {
    errors.push("Both companies returned the exact same company-playbook skill; give each staging company a distinct playbook.");
  }

  return errors;
}
