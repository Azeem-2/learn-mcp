import { describe, expect, it } from "vitest";
import {
  compareTenantSnapshots,
  decodeTokenClaims,
  readStagingIsolationConfig,
} from "../scripts/staging-isolation";
import type { TenantSnapshot } from "../scripts/staging-isolation";

function fakeJwt(payload: Record<string, unknown>): string {
  const encode = (obj: unknown) => btoa(JSON.stringify(obj)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  return `${encode({ alg: "EdDSA", typ: "JWT" })}.${encode(payload)}.signature`;
}

function makeSnapshot(label: string, orgId: string, userId: string, mark: string, draftQty: number): TenantSnapshot {
  return {
    label,
    orgId,
    userId,
    companies: [{ name: `${mark} Trading`, connected: true }],
    customers: [{ id: 1, name: `${mark} Harbor Market` }],
    products: [{ id: 10, name: `${mark} Saffron` }],
    orders: [{ orderId: 1001, customer: `${mark} Harbor Market` }],
    crossOrderChecks: [{ orderId: 1001, found: true, customer: `${mark} Harbor Market`, raw: `{"customer":"${mark} Harbor Market"}` }],
    salesSummaryRows: [{ name: `${mark} Harbor Market`, orders: 1, units: 2, revenue: 50 }],
    questionRows: [{ customer: `${mark} Harbor Market`, revenue: 50 }],
    policyPassages: [{ document: "discounts", line: 1, content: `${mark} max discount 10%` }],
    foundProducts: [{ id: 10, name: `${mark} Saffron` }],
    members: [{ name: `${mark} Admin`, email: `admin@${mark.toLowerCase()}.example`, role: "admin" }],
    draftExpected: { productId: 10, quantity: draftQty },
    draftItems: [{ productId: 10, quantity: draftQty, name: `${mark} Saffron` }],
    draftCleared: true,
    skills: ["monthly-sales-review", "company-playbook"],
    companyPlaybook: `# ${mark} Playbook\nMonthly target: ${draftQty * 10000}`,
    events: [{ eventId: `evt_${mark.toLowerCase()}_1`, name: "order.created", data: { orderId: 1001, customerName: `${mark} Harbor Market` } }],
    auditEntries: [{ actor: userId, tool: "list_orders", result: "ok", requestId: `req_${mark.toLowerCase()}_1` }],
    taskProbes: [{ taskId: "00000000-0000-4000-8000-000000000099", found: false, raw: '{"error":{"code":-32602,"message":"Task not found."}}' }],
    rawResponses: { "tool:list_orders": `{"orders":[{"orderId":1001,"customer":"${mark} Harbor Market"}]}` },
  };
}

describe("staging isolation config and token decoding", () => {
  it("fails when any token or URL is missing or invalid, without leaking token values", () => {
    const missingB = readStagingIsolationConfig({
      STAGING_MCP_URL: "https://staging.example/mcp",
      STAGING_TOKEN: "secret-token-a",
    });
    expect(missingB).toEqual({ ok: false, missing: ["STAGING_TOKEN_B"] });
    expect(JSON.stringify(missingB)).not.toContain("secret-token-a");

    const badUrl = readStagingIsolationConfig({
      STAGING_MCP_URL: "ftp://staging.example/mcp",
      STAGING_TOKEN: "a",
      STAGING_TOKEN_B: "b",
    });
    expect(badUrl.ok).toBe(false);

    const valid = readStagingIsolationConfig({
      STAGING_MCP_URL: "https://staging.example/mcp",
      STAGING_TOKEN: "tok-a",
      STAGING_TOKEN_B: "tok-b",
    });
    expect(valid).toEqual({
      ok: true,
      config: { stagingMcpUrl: "https://staging.example/mcp", tokenA: "tok-a", tokenB: "tok-b", taskIdA: undefined, taskIdB: undefined },
    });
  });

  it("decodes org_id and sub from JWT payloads and rejects malformed tokens", () => {
    const jwt = fakeJwt({ org_id: "org-alpha", sub: "user-1" });
    expect(decodeTokenClaims(jwt)).toEqual({ orgId: "org-alpha", userId: "user-1" });
    expect(decodeTokenClaims("not-a-jwt")).toBeNull();
    expect(decodeTokenClaims(fakeJwt({ sub: "user-1" }))).toBeNull();
  });
});

describe("compareTenantSnapshots", () => {
  it("passes when two distinct companies have isolated, non-empty data", () => {
    const a = makeSnapshot("Company A", "org_alpha", "usr_alpha", "ALPHA", 1);
    const b = makeSnapshot("Company B", "org_beta", "usr_beta", "BETA", 2);
    expect(compareTenantSnapshots(a, b)).toEqual([]);
  });

  it("fails when both tokens belong to the same company", () => {
    const a = makeSnapshot("Company A", "org_same", "usr_1", "ALPHA", 1);
    const b = makeSnapshot("Company B", "org_same", "usr_2", "BETA", 2);
    const errors = compareTenantSnapshots(a, b);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain("same company");
  });

  it("fails when any compared list is empty on both sides", () => {
    const a = makeSnapshot("Company A", "org_alpha", "usr_alpha", "ALPHA", 1);
    const b = makeSnapshot("Company B", "org_beta", "usr_beta", "BETA", 2);
    a.orders = [];
    b.orders = [];
    a.events = [];
    b.events = [];
    a.companyPlaybook = null;
    b.companyPlaybook = null;
    const errors = compareTenantSnapshots(a, b);
    expect(errors.some((e) => e.includes("orders is empty on both"))).toBe(true);
    expect(errors.some((e) => e.includes("events is empty on both"))).toBe(true);
    expect(errors.some((e) => e.includes("neither company has a company-playbook"))).toBe(true);
  });

  it("catches company ID, order+customer, member, draft, task, skill, event, and audit leaks", () => {
    const a = makeSnapshot("Company A", "org_alpha", "usr_alpha", "ALPHA", 1);
    const b = makeSnapshot("Company B", "org_beta", "usr_beta", "BETA", 2);

    // 1) Company ID leak in raw response.
    a.rawResponses["tool:list_catalog"] = `{"leaked":"org_beta"}`;
    // 2) Order number with the other company's customer.
    b.orders.push({ orderId: 1001, customer: "ALPHA Harbor Market" });
    b.crossOrderChecks.push({ orderId: 1001, found: true, customer: "ALPHA Harbor Market", raw: "{}" });
    // 3) Member email overlap.
    b.members.push({ name: "Leaked", email: "admin@alpha.example", role: "admin" });
    // 4) Draft line leak and failed cleanup.
    a.draftItems.push({ productId: 10, quantity: 2, name: "BETA Saffron" });
    b.draftCleared = false;
    // 5) Task readable across tenants.
    b.taskProbes.push({ taskId: "11111111-1111-4111-8111-111111111111", found: true, raw: '{"status":"working"}' });
    // 6) Identical company playbook returned to both companies.
    b.companyPlaybook = a.companyPlaybook;
    // 7) Shared event ID.
    b.events.push({ eventId: "evt_alpha_1", name: "order.created", data: { orderId: 1001, customerName: "ALPHA Harbor Market" } });
    // 8) Shared audit requestId and cross-user actor.
    b.auditEntries.push({ actor: "usr_alpha", tool: "list_orders", result: "ok", requestId: "req_alpha_1" });

    const errors = compareTenantSnapshots(a, b);
    expect(errors.some((e) => e.includes("leaked Company B's company ID"))).toBe(true);
    expect(errors.some((e) => e.includes("list_orders saw Company A's order 1001"))).toBe(true);
    expect(errors.some((e) => e.includes("get_order(1001) returned Company A's customer"))).toBe(true);
    expect(errors.some((e) => e.includes("Shared member email"))).toBe(true);
    expect(errors.some((e) => e.includes("view_draft leaked Company B's temporary draft line"))).toBe(true);
    expect(errors.some((e) => e.includes("failed to remove its temporary draft line"))).toBe(true);
    expect(errors.some((e) => e.includes("could read Company A's task"))).toBe(true);
    expect(errors.some((e) => e.includes("exact same company-playbook skill"))).toBe(true);
    expect(errors.some((e) => e.includes("Shared event ID"))).toBe(true);
    expect(errors.some((e) => e.includes("Shared audit requestId"))).toBe(true);
    expect(errors.some((e) => e.includes("audit log contained rows for Company A's user"))).toBe(true);
  });
});
