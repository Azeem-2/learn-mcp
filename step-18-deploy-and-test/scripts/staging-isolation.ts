// Pure config parsing, JWT claim decoding, and cross-tenant comparison for scripts/check-staging-isolation.ts.

export type StagingIsolationConfig = {
  stagingMcpUrl: string;
  tokenA: string;
  tokenB: string;
  taskIdA?: string;
  taskIdB?: string;
};

export type StagingConfigResult =
  | { ok: true; config: StagingIsolationConfig }
  | { ok: false; missing: string[]; invalid?: string };

export type TokenClaims = { orgId: string; userId: string };
export type OrderSummary = { orderId: number; customer: string };
export type MemberSummary = { name: string; email: string; role: string };
export type DraftLine = { productId: number; quantity: number; name: string | null };
export type EventSummary = { eventId: string; name: string; data: Record<string, unknown> };
export type AuditSummary = { actor: string; tool: string; result: string; requestId: string };
export type CrossOrderCheck = { orderId: number; found: boolean; customer: string | null; raw: string };
export type TaskProbe = { taskId: string; found: boolean; raw: string };

export type TenantSnapshot = {
  label: string;
  orgId: string;
  userId: string;
  companies: { name: string; connected: boolean }[];
  customers: { id: number; name: string }[];
  products: { id: number; name: string }[];
  orders: OrderSummary[];
  crossOrderChecks: CrossOrderCheck[];
  salesSummaryRows: Record<string, unknown>[];
  questionRows: Record<string, unknown>[];
  policyPassages: { document: string; line: number; content: string }[];
  foundProducts: { id: number; name: string }[];
  members: MemberSummary[];
  draftExpected: { productId: number; quantity: number } | null;
  draftItems: DraftLine[];
  draftCleared: boolean;
  skills: string[];
  companyPlaybook: string | null;
  events: EventSummary[];
  auditEntries: AuditSummary[];
  taskProbes: TaskProbe[];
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
      taskIdA: env.STAGING_TASK_ID_A?.trim() || undefined,
      taskIdB: env.STAGING_TASK_ID_B?.trim() || undefined,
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

function exclusiveNames(owner: readonly { name: string }[], other: readonly { name: string }[]): Set<string> {
  const otherSet = new Set(other.map((item) => norm(item.name)));
  return new Set(owner.map((item) => norm(item.name)).filter((name) => name && !otherSet.has(name)));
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

  const otherCustomers = exclusiveNames(other.customers, viewer.customers);
  const otherOrderPairs = new Set(
    other.orders.filter((o) => otherCustomers.has(norm(o.customer))).map((o) => `${o.orderId}:${norm(o.customer)}`),
  );

  for (const order of viewer.orders) {
    if (otherOrderPairs.has(`${order.orderId}:${norm(order.customer)}`) || otherCustomers.has(norm(order.customer))) {
      errors.push(`${viewer.label} list_orders saw ${other.label}'s order ${order.orderId} (${order.customer}).`);
    }
  }
  for (const check of viewer.crossOrderChecks) {
    if (check.found && check.customer && otherCustomers.has(norm(check.customer))) {
      errors.push(`${viewer.label} get_order(${check.orderId}) returned ${other.label}'s customer "${check.customer}".`);
    }
  }
  for (const row of [...viewer.salesSummaryRows, ...viewer.questionRows]) {
    const name = typeof row.name === "string" ? row.name : typeof row.customer === "string" ? row.customer : null;
    if (name && otherCustomers.has(norm(name))) {
      errors.push(`${viewer.label} summary/question rows leaked ${other.label}'s customer "${name}".`);
    }
  }
  for (const event of viewer.events) {
    const customer = typeof event.data.customerName === "string" ? event.data.customerName : null;
    if (customer && otherCustomers.has(norm(customer))) {
      errors.push(`${viewer.label} events leaked ${other.label}'s customer "${customer}" (event ${event.eventId}).`);
    }
  }
  for (const probe of viewer.taskProbes) {
    if (probe.found) errors.push(`${viewer.label} could read ${other.label}'s task ${probe.taskId}.`);
    if (probe.raw.includes(other.orgId)) errors.push(`${viewer.label} task probe ${probe.taskId} leaked ${other.label}'s company ID.`);
  }

  // Draft isolation: viewer must see its own temporary line and never the other user's line marker.
  if (!viewer.draftExpected) {
    errors.push(`${viewer.label} did not add a temporary draft line to verify draft isolation.`);
  } else {
    const expected = viewer.draftExpected;
    const sawOwn = viewer.draftItems.some((item) => item.productId === expected.productId && item.quantity === expected.quantity);
    if (!sawOwn) errors.push(`${viewer.label} view_draft did not contain its own temporary line.`);
    if (other.draftExpected && (other.draftExpected.productId !== expected.productId || other.draftExpected.quantity !== expected.quantity)) {
      const sawOther = viewer.draftItems.some(
        (item) => item.productId === other.draftExpected!.productId && item.quantity === other.draftExpected!.quantity,
      );
      if (sawOther) errors.push(`${viewer.label} view_draft leaked ${other.label}'s temporary draft line.`);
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
    ["customers", a.customers, b.customers],
    ["products", a.products, b.products],
    ["orders", a.orders, b.orders],
    ["sales summary rows", a.salesSummaryRows, b.salesSummaryRows],
    ["business question rows", a.questionRows, b.questionRows],
    ["policy passages", a.policyPassages, b.policyPassages],
    ["product search results", a.foundProducts, b.foundProducts],
    ["company members", a.members, b.members],
    ["skills", a.skills, b.skills],
    ["events", a.events, b.events],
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

  const memberOverlap = overlap(a.members.map((m) => norm(m.email)), new Set(b.members.map((m) => norm(m.email))));
  if (memberOverlap.length > 0) errors.push(`Shared member email(s) across companies: ${memberOverlap.join(", ")}.`);

  const eventOverlap = overlap(a.events.map((e) => e.eventId), new Set(b.events.map((e) => e.eventId)));
  if (eventOverlap.length > 0) errors.push(`Shared event ID(s) across companies: ${eventOverlap.join(", ")}.`);

  const auditOverlap = overlap(a.auditEntries.map((e) => e.requestId), new Set(b.auditEntries.map((e) => e.requestId)));
  if (auditOverlap.length > 0) errors.push(`Shared audit requestId(s) across companies: ${auditOverlap.join(", ")}.`);

  if (a.companyPlaybook === null && b.companyPlaybook === null) {
    errors.push("Nothing to compare: neither company has a company-playbook skill configured on staging.");
  } else if (a.companyPlaybook !== null && b.companyPlaybook !== null && a.companyPlaybook.trim() === b.companyPlaybook.trim()) {
    errors.push("Both companies returned the exact same company-playbook skill; give each staging company a distinct playbook.");
  }

  return errors;
}
