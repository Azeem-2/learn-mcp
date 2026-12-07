// Live cross-tenant isolation check against a deployed staging server (`npm run test:staging`).
// Connects as two users from two companies, calls every read-only tool plus skills,
// and a temporary single PO draft line per user (live simultaneously, always removed in finally),
// and fails on any leak, missing token, same company, or empty list on both sides.
import { compareTenantSnapshots, decodeTokenClaims, readStagingIsolationConfig } from "./staging-isolation.ts";
import type { AuditSummary, DraftLine, MemberSummary, PoSummary, StockSummary, SupplierSummary, TenantSnapshot } from "./staging-isolation.ts";

const protocolVersion = "2026-07-28";
const playbookUri = "skill://stockroom/company-playbook/SKILL.md";

type RpcReply = { result?: Record<string, unknown>; error?: { code: number; message: string } };
type ToolCallReply = { isError?: boolean; content?: { type: string; text?: string }[]; structuredContent?: Record<string, unknown> };

class McpCaller {
  private nextId = 1;
  readonly label: string;
  private readonly url: string;
  private readonly token: string;
  constructor(label: string, url: string, token: string) {
    this.label = label;
    this.url = url;
    this.token = token;
  }

  // The Workers Free plan allows about 10 ms of CPU per request and refuses some requests with HTTP 503
  // (error 1102) before they finish. Retry those, but never a call that adds stock to a draft: a refused
  // attempt may already have saved, so repeating it could double the line and must fail the check instead.
  private async send(method: string, params: Record<string, unknown>, headers: Record<string, string>, body: string) {
    const items = (params.arguments as { items?: { quantity?: number }[] } | undefined)?.items;
    const adds = method === "tools/call" && /^add_to_(po_)?draft$/.test(String(params.name)) && items?.some((i) => (i.quantity ?? 0) > 0);
    const attempts = adds ? 1 : 6;
    for (let attempt = 1; ; attempt++) {
      const response = await fetch(this.url, { method: "POST", headers, body });
      if (response.status !== 503 || attempt >= attempts) return response;
      await response.body?.cancel();
      console.error(`${this.label} ${method} was refused with HTTP 503 (CPU limit). Retrying (${attempt} of ${attempts - 1}).`);
      await new Promise((resolve) => setTimeout(resolve, 10_000 * attempt));
    }
  }

  async rpc(method: string, params: Record<string, unknown> = {}): Promise<RpcReply> {
    const id = this.nextId++;
    const target = method === "resources/read" || method === "skills/get" ? params.uri : params.name;
    const headers: Record<string, string> = {
      authorization: `Bearer ${this.token}`,
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
      "mcp-protocol-version": protocolVersion,
      "mcp-method": method,
    };
    if (typeof target === "string") headers["mcp-name"] = target;
    const body = JSON.stringify({
      jsonrpc: "2.0",
      id,
      method,
      params: {
        ...params,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": protocolVersion,
          "io.modelcontextprotocol/clientInfo": { name: "staging-isolation-check", version: "1.0.0" },
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    });
    const response = await this.send(method, params, headers, body);
    if (!response.ok) throw new Error(`${this.label} ${method} failed with HTTP ${response.status}.`);
    const text = await response.text();
    if (response.headers.get("content-type")?.startsWith("text/event-stream")) {
      const line = text.split(/\r?\n/).find((entry) => entry.startsWith("data:"));
      if (!line) throw new Error(`${this.label} ${method} returned an empty event stream.`);
      return JSON.parse(line.slice("data:".length)) as RpcReply;
    }
    return JSON.parse(text) as RpcReply;
  }

  async callTool(name: string, args: Record<string, unknown> = {}): Promise<ToolCallReply> {
    const reply = await this.rpc("tools/call", { name, arguments: args });
    if (reply.error) throw new Error(`${this.label} tool ${name} RPC error ${reply.error.code}: ${reply.error.message}`);
    return (reply.result ?? {}) as ToolCallReply;
  }
}

async function readTool(
  caller: McpCaller,
  rawResponses: Record<string, string>,
  name: string,
  args: Record<string, unknown> = {},
): Promise<ToolCallReply> {
  const result = await caller.callTool(name, args);
  rawResponses[`tool:${name}`] = JSON.stringify(result);
  if (result.isError) {
    throw new Error(`${caller.label} read-only tool ${name} failed: ${result.content?.[0]?.text ?? "unknown error"}`);
  }
  return result;
}

async function collectReadSnapshot(caller: McpCaller, claims: { orgId: string; userId: string }): Promise<TenantSnapshot> {
  const rawResponses: Record<string, string> = {};
  const companiesRes = await readTool(caller, rawResponses, "list_my_companies");
  const stockRes = await readTool(caller, rawResponses, "list_stock", { limit: 50 });
  const suppliersRes = await readTool(caller, rawResponses, "list_suppliers");
  const posRes = await readTool(caller, rawResponses, "list_purchase_orders", { limit: 25 });
  await readTool(caller, rawResponses, "open_reorder_form");
  await readTool(caller, rawResponses, "show_inventory_dashboard", {
    title: "Staging isolation check",
    sections: [{ kind: "kpis", metrics: ["total_skus", "low_stock_skus", "open_pos"] }],
  });
  await readTool(caller, rawResponses, "get_company_settings");
  await readTool(caller, rawResponses, "get_reorder_guide");
  const membersRes = await readTool(caller, rawResponses, "list_company_members");

  const stock = (stockRes.structuredContent?.items ?? []) as StockSummary[];
  if (stock.length > 0) await readTool(caller, rawResponses, "get_product", { productId: stock[0].productId });
  const purchaseOrders = (posRes.structuredContent?.orders ?? []) as PoSummary[];
  if (purchaseOrders.length > 0) await readTool(caller, rawResponses, "get_purchase_order", { poId: purchaseOrders[0].poId });

  const skillsReply = await caller.rpc("skills/list");
  rawResponses["skills/list"] = JSON.stringify(skillsReply);
  // The 2026-07-28 skills list puts each skill's name in its frontmatter, not at the top level.
  const skills = ((skillsReply.result?.skills ?? []) as { name?: string; frontmatter?: { name?: string } }[])
    .map((s) => s.frontmatter?.name ?? s.name)
    .filter((name): name is string => typeof name === "string");
  let companyPlaybook: string | null = null;
  if (skills.includes("company-playbook")) {
    const readPlaybook = await caller.rpc("resources/read", { uri: playbookUri });
    rawResponses["resources/read:company-playbook"] = JSON.stringify(readPlaybook);
    const contents = (readPlaybook.result?.contents ?? []) as { text?: string }[];
    companyPlaybook = contents[0]?.text ?? null;
  }

  const auditRes = await readTool(caller, rawResponses, "list_audit_log", { limit: 50 });

  return {
    label: caller.label,
    orgId: claims.orgId,
    userId: claims.userId,
    companies: (companiesRes.structuredContent?.companies ?? []) as { name: string; connected: boolean }[],
    stock,
    suppliers: (suppliersRes.structuredContent?.suppliers ?? []) as SupplierSummary[],
    purchaseOrders,
    crossPoChecks: [],
    members: (membersRes.structuredContent?.members ?? []) as MemberSummary[],
    draftExpected: null,
    draftItems: [],
    draftCleared: false,
    skills,
    companyPlaybook,
    auditEntries: (auditRes.structuredContent?.entries ?? []) as AuditSummary[],
    rawResponses,
  };
}

// Adds one temporary PO draft line per user simultaneously so both are live during view_po_draft, then removes both.
async function verifyDraftIsolation(callerA: McpCaller, snapA: TenantSnapshot, callerB: McpCaller, snapB: TenantSnapshot) {
  const entries = [
    { caller: callerA, snap: snapA, quantity: 1 },
    { caller: callerB, snap: snapB, quantity: 2 },
  ];
  const added: { caller: McpCaller; snap: TenantSnapshot; productId: number }[] = [];
  try {
    for (const { caller, snap, quantity } of entries) {
      const before = await caller.callTool("view_po_draft");
      const existing = new Set(((before.structuredContent?.items ?? []) as DraftLine[]).map((i) => i.productId));
      const candidate = snap.stock.find((p) => !existing.has(p.productId));
      if (!candidate) continue;
      const res = await caller.callTool("add_to_po_draft", { items: [{ productId: candidate.productId, quantity }] });
      if (res.isError) throw new Error(`${caller.label} add_to_po_draft failed: ${res.content?.[0]?.text ?? "error"}`);
      snap.draftExpected = { productId: candidate.productId, quantity };
      added.push({ caller, snap, productId: candidate.productId });
    }
    await Promise.all(entries.map(async ({ caller, snap }) => {
      const viewed = await readTool(caller, snap.rawResponses, "view_po_draft");
      snap.draftItems = (viewed.structuredContent?.items ?? []) as DraftLine[];
    }));
  } finally {
    await Promise.all(added.map(async ({ caller, snap, productId }) => {
      const removed = await caller.callTool("add_to_po_draft", { items: [{ productId, quantity: 0 }] });
      snap.draftCleared = !removed.isError;
    }));
  }
}

async function probeCrossPos(viewer: McpCaller, viewerSnap: TenantSnapshot, otherSnap: TenantSnapshot) {
  for (const po of otherSnap.purchaseOrders.slice(0, 3)) {
    const res = await viewer.callTool("get_purchase_order", { poId: po.poId });
    const raw = JSON.stringify(res);
    viewerSnap.rawResponses[`tool:get_purchase_order:cross:${po.poId}`] = raw;
    const returned = res.structuredContent?.order as { supplierName?: string } | undefined;
    viewerSnap.crossPoChecks.push({
      poId: po.poId,
      found: !res.isError && Boolean(returned),
      supplierName: returned?.supplierName ?? null,
      raw,
    });
  }
}

async function main() {
  const parsed = readStagingIsolationConfig(process.env);
  if (!parsed.ok) {
    console.error(parsed.missing.length
      ? `Missing required setting(s) in .dev.vars or environment: ${parsed.missing.join(", ")}`
      : `Invalid setting: ${parsed.invalid}`);
    process.exit(1);
  }
  const { config } = parsed;
  const [claimsA, claimsB] = [decodeTokenClaims(config.tokenA), decodeTokenClaims(config.tokenB)];
  if (!claimsA || !claimsB) {
    console.error("STAGING_TOKEN and STAGING_TOKEN_B must be valid JWT access tokens containing org_id and sub claims.");
    process.exit(1);
  }
  if (claimsA.orgId === claimsB.orgId) {
    console.error("STAGING_TOKEN and STAGING_TOKEN_B belong to the same company. Provide tokens from two different companies.");
    process.exit(1);
  }

  const callerA = new McpCaller("Company A", config.stagingMcpUrl, config.tokenA);
  const callerB = new McpCaller("Company B", config.stagingMcpUrl, config.tokenB);
  const [snapA, snapB] = await Promise.all([
    collectReadSnapshot(callerA, claimsA),
    collectReadSnapshot(callerB, claimsB),
  ]);
  await verifyDraftIsolation(callerA, snapA, callerB, snapB);
  await Promise.all([probeCrossPos(callerA, snapA, snapB), probeCrossPos(callerB, snapB, snapA)]);

  const errors = compareTenantSnapshots(snapA, snapB);
  if (errors.length > 0) {
    console.error("Staging cross-tenant isolation check FAILED:");
    for (const err of errors) console.error(`- ${err}`);
    process.exit(1);
  }
  console.log("Staging cross-tenant isolation check PASSED across all read-only tools, PO drafts, skills, and audit rows.");
}

if (process.argv[1]?.endsWith("check-staging-isolation.ts")) await main();
