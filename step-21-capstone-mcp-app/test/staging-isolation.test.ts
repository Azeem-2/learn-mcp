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
    companies: [{ name: `${mark} Distributors`, connected: true }],
    stock: [{ productId: 1, sku: `${mark}-SKU-01`, name: `${mark} Tea` }],
    suppliers: [{ supplierId: 1, name: `${mark} Leaf Co.` }],
    purchaseOrders: [{ poId: 1001, supplierName: `${mark} Leaf Co.` }],
    crossPoChecks: [{ poId: 1001, found: false, supplierName: null, raw: '{"isError":true}' }],
    members: [{ name: `${mark} Manager`, email: `mgr@${mark.toLowerCase()}.example`, role: "manager" }],
    draftExpected: { productId: 1, quantity: draftQty },
    draftItems: [{ productId: 1, quantity: draftQty, name: `${mark} Tea` }],
    draftCleared: true,
    skills: ["weekly-reorder-review", "company-playbook"],
    companyPlaybook: `# ${mark} Playbook\nOrder window: ${mark} Mondays`,
    auditEntries: [{ actor: userId, tool: "list_stock", result: "ok", requestId: `req_${mark.toLowerCase()}_1` }],
    rawResponses: { "tool:list_stock": `{"items":[{"sku":"${mark}-SKU-01"}]}` },
  };
}

describe("staging isolation config and token decoding", () => {
  it("fails when any token or URL is missing or invalid, without leaking token values", () => {
    const missingB = readStagingIsolationConfig({ STAGING_MCP_URL: "https://staging.example/mcp", STAGING_TOKEN: "secret-a" });
    expect(missingB).toEqual({ ok: false, missing: ["STAGING_TOKEN_B"] });
    expect(JSON.stringify(missingB)).not.toContain("secret-a");
    expect(readStagingIsolationConfig({ STAGING_MCP_URL: "ftp://staging.example/mcp", STAGING_TOKEN: "a", STAGING_TOKEN_B: "b" }).ok).toBe(false);
    expect(readStagingIsolationConfig({ STAGING_MCP_URL: "https://staging.example/mcp", STAGING_TOKEN: "tok-a", STAGING_TOKEN_B: "tok-b" }))
      .toEqual({ ok: true, config: { stagingMcpUrl: "https://staging.example/mcp", tokenA: "tok-a", tokenB: "tok-b" } });
  });

  it("decodes org_id and sub from JWT payloads and rejects malformed tokens", () => {
    expect(decodeTokenClaims(fakeJwt({ org_id: "org-alpha", sub: "user-1" }))).toEqual({ orgId: "org-alpha", userId: "user-1" });
    expect(decodeTokenClaims("not-a-jwt")).toBeNull();
    expect(decodeTokenClaims(fakeJwt({ sub: "user-1" }))).toBeNull();
  });
});

describe("compareTenantSnapshots", () => {
  it("passes when two distinct companies have isolated, non-empty inventory data", () => {
    const a = makeSnapshot("Company A", "org_alpha", "usr_alpha", "ALPHA", 1);
    const b = makeSnapshot("Company B", "org_beta", "usr_beta", "BETA", 2);
    expect(compareTenantSnapshots(a, b)).toEqual([]);
  });

  it("fails when tokens belong to the same company or lists are empty", () => {
    const a = makeSnapshot("Company A", "org_same", "usr_1", "ALPHA", 1);
    const b = makeSnapshot("Company B", "org_same", "usr_2", "BETA", 2);
    expect(compareTenantSnapshots(a, b)[0]).toContain("same company");

    const c = makeSnapshot("Company A", "org_a", "usr_a", "ALPHA", 1);
    const d = makeSnapshot("Company B", "org_b", "usr_b", "BETA", 2);
    c.purchaseOrders = [];
    d.purchaseOrders = [];
    c.companyPlaybook = null;
    d.companyPlaybook = null;
    const errors = compareTenantSnapshots(c, d);
    expect(errors.some((e) => e.includes("purchase orders is empty on both"))).toBe(true);
    expect(errors.some((e) => e.includes("neither company has a company-playbook"))).toBe(true);
  });

  it("catches company ID, SKU, PO, member, draft, playbook and audit leaks", () => {
    const a = makeSnapshot("Company A", "org_alpha", "usr_alpha", "ALPHA", 1);
    const b = makeSnapshot("Company B", "org_beta", "usr_beta", "BETA", 2);

    a.rawResponses["tool:list_stock"] = `{"leaked":"org_beta"}`;
    b.stock.push({ productId: 9, sku: "ALPHA-SKU-01", name: "ALPHA Tea" });
    b.purchaseOrders.push({ poId: 1001, supplierName: "ALPHA Leaf Co." });
    b.crossPoChecks.push({ poId: 1001, found: true, supplierName: "ALPHA Leaf Co.", raw: "{}" });
    b.members.push({ name: "Leaked", email: "mgr@alpha.example", role: "manager" });
    a.draftItems.push({ productId: 1, quantity: 2, name: "BETA Tea" });
    b.draftCleared = false;
    b.companyPlaybook = a.companyPlaybook;
    b.auditEntries.push({ actor: "usr_alpha", tool: "list_stock", result: "ok", requestId: "req_alpha_1" });

    const errors = compareTenantSnapshots(a, b);
    expect(errors.some((e) => e.includes("leaked Company B's company ID"))).toBe(true);
    expect(errors.some((e) => e.includes("Shared SKU(s) across companies"))).toBe(true);
    expect(errors.some((e) => e.includes("list_purchase_orders saw Company A's PO"))).toBe(true);
    expect(errors.some((e) => e.includes("get_purchase_order(1001) returned Company A's supplier"))).toBe(true);
    expect(errors.some((e) => e.includes("Shared member email"))).toBe(true);
    expect(errors.some((e) => e.includes("view_po_draft leaked Company B's temporary draft line"))).toBe(true);
    expect(errors.some((e) => e.includes("failed to remove its temporary draft line"))).toBe(true);
    expect(errors.some((e) => e.includes("exact same company-playbook skill"))).toBe(true);
    expect(errors.some((e) => e.includes("Shared audit requestId"))).toBe(true);
    expect(errors.some((e) => e.includes("audit log contained rows for Company A's user"))).toBe(true);
  });
});
