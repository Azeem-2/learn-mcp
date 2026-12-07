// Live cross-tenant isolation check against a deployed staging server (`npm run test:staging`).
// Connects as two users from two companies, calls every read-only tool plus skills, events, tasks,
// and a temporary single draft line per user (live simultaneously, always removed in finally),
// and fails on any leak, missing token, same company, or empty list on both sides.
import { compareTenantSnapshots, decodeTokenClaims, readStagingIsolationConfig } from "./staging-isolation.ts";
import type { AuditSummary, DraftLine, EventSummary, MemberSummary, OrderSummary, TenantSnapshot } from "./staging-isolation.ts";

const protocolVersion = "2026-07-28";
const playbookUri = "skill://stockroom/company-playbook/SKILL.md";
const sentinelUuid = "00000000-0000-4000-8000-000000000099";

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
    const target = method === "resources/read" || method === "skills/get"
      ? params.uri
      : method.startsWith("tasks/") ? params.taskId : params.name;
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
          "io.modelcontextprotocol/clientCapabilities": { extensions: { "io.modelcontextprotocol/tasks": {} } },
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
  allowToolError = false,
): Promise<ToolCallReply> {
  const result = await caller.callTool(name, args);
  rawResponses[`tool:${name}`] = JSON.stringify(result);
  if (result.isError && !allowToolError) {
    throw new Error(`${caller.label} read-only tool ${name} failed: ${result.content?.[0]?.text ?? "unknown error"}`);
  }
  return result;
}

async function collectReadSnapshot(
  caller: McpCaller,
  claims: { orgId: string; userId: string },
  otherTaskId: string | undefined,
): Promise<TenantSnapshot> {
  const rawResponses: Record<string, string> = {};
  const listed = await caller.rpc("tools/list");
  const tools = (listed.result?.tools ?? []) as { name: string; annotations?: { readOnlyHint?: boolean } }[];
  const readOnlyNames = new Set(tools.filter((t) => t.annotations?.readOnlyHint === true).map((t) => t.name));

  await readTool(caller, rawResponses, "describe_schema");
  const companiesRes = await readTool(caller, rawResponses, "list_my_companies");
  const catalogRes = await readTool(caller, rawResponses, "list_catalog");
  await readTool(caller, rawResponses, "open_order_form");
  const ordersRes = await readTool(caller, rawResponses, "list_orders", { limit: 25 });
  const summaryRes = await readTool(caller, rawResponses, "get_sales_summary", { groupBy: "customer" });
  const questionRes = await readTool(caller, rawResponses, "answer_business_question", { question: "best_customers" });
  await readTool(caller, rawResponses, "compare_designs", { question: "revenue_by_city" });
  await readTool(caller, rawResponses, "get_company_settings");
  const membersRes = await readTool(caller, rawResponses, "list_company_members");
  const policyRes = await readTool(caller, rawResponses, "search_sales_policy", { question: "discount returns credit policy" });
  const findRes = await readTool(caller, rawResponses, "find_products", { need: "spice tea oil coffee" });
  const eventsRes = await readTool(caller, rawResponses, "list_recent_events", { limit: 50 });
  await readTool(caller, rawResponses, "get_import_status", { importId: sentinelUuid }, true);
  await readTool(caller, rawResponses, "get_report_status", { runId: otherTaskId ?? sentinelUuid }, true);

  const orders = (ordersRes.structuredContent?.orders ?? []) as OrderSummary[];
  if (orders.length > 0) await readTool(caller, rawResponses, "get_order", { orderId: orders[0].orderId });

  for (const name of readOnlyNames) {
    if (!(`tool:${name}` in rawResponses) && name !== "list_audit_log" && name !== "view_draft") {
      await readTool(caller, rawResponses, name);
    }
  }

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

  const pollReply = await caller.rpc("events/poll", { name: "order.created", cursor: "v1:0:0", maxEvents: 50 });
  rawResponses["events/poll"] = JSON.stringify(pollReply);
  const probeId = otherTaskId ?? sentinelUuid;
  const taskReply = await caller.rpc("tasks/get", { taskId: probeId });
  rawResponses["tasks/get"] = JSON.stringify(taskReply);
  const auditRes = await readTool(caller, rawResponses, "list_audit_log", { limit: 50 });

  const recentEvents = (eventsRes.structuredContent?.events ?? []) as EventSummary[];
  const polledEvents = (pollReply.result?.events ?? []) as EventSummary[];
  const mergedEvents = [...new Map([...recentEvents, ...polledEvents].map((e) => [e.eventId, e])).values()];

  return {
    label: caller.label,
    orgId: claims.orgId,
    userId: claims.userId,
    companies: (companiesRes.structuredContent?.companies ?? []) as { name: string; connected: boolean }[],
    customers: (catalogRes.structuredContent?.customers ?? []) as { id: number; name: string }[],
    products: (catalogRes.structuredContent?.products ?? []) as { id: number; name: string }[],
    orders,
    crossOrderChecks: [],
    salesSummaryRows: (summaryRes.structuredContent?.rows ?? []) as Record<string, unknown>[],
    questionRows: (questionRes.structuredContent?.rows ?? []) as Record<string, unknown>[],
    policyPassages: (policyRes.structuredContent?.passages ?? []) as { document: string; line: number; content: string }[],
    foundProducts: (findRes.structuredContent?.products ?? []) as { id: number; name: string }[],
    members: (membersRes.structuredContent?.members ?? []) as MemberSummary[],
    draftExpected: null,
    draftItems: [],
    draftCleared: false,
    skills,
    companyPlaybook,
    events: mergedEvents,
    auditEntries: (auditRes.structuredContent?.entries ?? []) as AuditSummary[],
    taskProbes: [{ taskId: probeId, found: !taskReply.error && Boolean(taskReply.result), raw: JSON.stringify(taskReply) }],
    rawResponses,
  };
}

// Adds one temporary draft line per user simultaneously so both are live during view_draft, then removes both.
async function verifyDraftIsolation(callerA: McpCaller, snapA: TenantSnapshot, callerB: McpCaller, snapB: TenantSnapshot) {
  const entries = [
    { caller: callerA, snap: snapA, quantity: 1 },
    { caller: callerB, snap: snapB, quantity: 2 },
  ];
  const added: { caller: McpCaller; snap: TenantSnapshot; productId: number }[] = [];
  try {
    for (const { caller, snap, quantity } of entries) {
      const before = await caller.callTool("view_draft");
      const existing = new Set(((before.structuredContent?.items ?? []) as DraftLine[]).map((i) => i.productId));
      const candidate = snap.products.find((p) => !existing.has(p.id));
      if (!candidate) continue;
      const res = await caller.callTool("add_to_draft", { items: [{ productId: candidate.id, quantity }] });
      if (res.isError) throw new Error(`${caller.label} add_to_draft failed: ${res.content?.[0]?.text ?? "error"}`);
      snap.draftExpected = { productId: candidate.id, quantity };
      added.push({ caller, snap, productId: candidate.id });
    }
    await Promise.all(entries.map(async ({ caller, snap }) => {
      const viewed = await readTool(caller, snap.rawResponses, "view_draft");
      snap.draftItems = (viewed.structuredContent?.items ?? []) as DraftLine[];
    }));
  } finally {
    await Promise.all(added.map(async ({ caller, snap, productId }) => {
      const removed = await caller.callTool("add_to_draft", { items: [{ productId, quantity: 0 }] });
      snap.draftCleared = !removed.isError;
    }));
  }
}

async function probeCrossOrders(viewer: McpCaller, viewerSnap: TenantSnapshot, otherSnap: TenantSnapshot) {
  for (const order of otherSnap.orders.slice(0, 3)) {
    const res = await viewer.callTool("get_order", { orderId: order.orderId });
    const raw = JSON.stringify(res);
    viewerSnap.rawResponses[`tool:get_order:cross:${order.orderId}`] = raw;
    const returned = res.structuredContent?.order as { customer?: string } | undefined;
    viewerSnap.crossOrderChecks.push({
      orderId: order.orderId,
      found: !res.isError && Boolean(returned),
      customer: returned?.customer ?? null,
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
    collectReadSnapshot(callerA, claimsA, config.taskIdB),
    collectReadSnapshot(callerB, claimsB, config.taskIdA),
  ]);
  await verifyDraftIsolation(callerA, snapA, callerB, snapB);
  await Promise.all([probeCrossOrders(callerA, snapA, snapB), probeCrossOrders(callerB, snapB, snapA)]);

  const errors = compareTenantSnapshots(snapA, snapB);
  if (errors.length > 0) {
    console.error("Staging cross-tenant isolation check FAILED:");
    for (const err of errors) console.error(`- ${err}`);
    process.exit(1);
  }
  console.log("Staging cross-tenant isolation check PASSED across all read-only tools, drafts, skills, events, tasks, and audit rows.");
}

if (process.argv[1]?.endsWith("check-staging-isolation.ts")) await main();
