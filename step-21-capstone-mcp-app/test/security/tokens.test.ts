import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { copyDemo } from "../../scripts/copy-demo";
import { createAuth, mcpScope, mcpScopes, scopes } from "../../src/auth";
import { createServer, managerTools, scopeForTool } from "../../src/server";
import { playbookSkillUri, sharedSkillUri } from "../../src/skills";
import { callTool, legacy, mcpRequest, modern, rpc } from "../mcp-http";
import { claimsOf, connect, fetchWorker, origin } from "../oauth";
import type { Person } from "../oauth";
import { urls } from "../sql";

let ada: Person;
let readOnlyToken: Person;
let writeToken: Person;
let bareToolsToken: Person;
let staffWithAdminScope: Person;

const join = (orgId: string, userId: string, role: string) => env.AUTH_DB
  .prepare("INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)")
  .bind(crypto.randomUUID(), orgId, userId, role, new Date().toISOString()).run();

beforeAll(async () => {
  ada = await connect("Ada");
  await copyDemo(urls.owner, ada.orgId);
  await callTool(ada, "update_playbook", { reorderRules: ["Ada bulk MOQ"] });

  readOnlyToken = await connect("Ada", { browser: ada.browser, orgId: ada.orgId, scope: `openid ${mcpScope} ${scopes.read}` });
  writeToken = await connect("Ada", { browser: ada.browser, orgId: ada.orgId, scope: `openid ${mcpScope} ${scopes.read} ${scopes.write}` });
  bareToolsToken = await connect("Ada", { browser: ada.browser, orgId: ada.orgId, scope: `openid ${mcpScope}` });

  const rawStaff = await connect("StaffMember");
  await join(ada.orgId, rawStaff.userId, "member");
  // Even when a staff token carries company:admin, the live database role check must still refuse manager tools.
  staffWithAdminScope = await connect("StaffMember", { browser: rawStaff.browser, orgId: ada.orgId });
});

describe("token verification and metadata", () => {
  async function signed(change: Record<string, unknown>) {
    const { token } = await createAuth(env).api.signJWT({ body: { payload: { ...claimsOf(ada.token), ...change } } });
    return token;
  }

  it("advertises all Stockroom Inventory scopes in protected resource metadata", async () => {
    const response = await fetchWorker(new Request(`${origin}/.well-known/oauth-protected-resource/mcp`));
    expect(response.status).toBe(200);
    const metadata = await response.json<{ resource: string; scopes_supported: string[] }>();
    expect(metadata.resource).toBe(`${origin}/mcp`);
    expect(metadata.scopes_supported).toEqual([...mcpScopes]);
  });

  it("asks a new client for every scope the tools need", async () => {
    const response = await fetchWorker(new Request(`${origin}/mcp`, { method: "POST" }));
    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate")).toContain(`scope="${mcpScopes.join(" ")}"`);
  });

  it("refuses wrong audience, wrong issuer and expired tokens with 401 and WWW-Authenticate", async () => {
    const now = Math.floor(Date.now() / 1000);
    const invalidTokens = [
      ["wrong audience", await signed({ aud: "https://other.example/mcp" })],
      ["wrong issuer", await signed({ iss: "https://other-issuer.example/api/auth" })],
      ["expired", await signed({ iat: now - 7200, exp: now - 3600 })],
    ] as const;

    for (const version of [modern, legacy]) {
      for (const [label, token] of invalidTokens) {
        const response = await fetchWorker(mcpRequest({ token }, "tools/call", { name: "list_stock", arguments: {} }, version));
        expect(response.status, `${label} ${version}`).toBe(401);
        expect(response.headers.get("www-authenticate"), `${label} ${version}`).toContain("resource_metadata=");
        expect(response.headers.get("access-control-expose-headers"), `${label} ${version}`).toBe("WWW-Authenticate");
      }
    }
  });
});

describe("per-tool scopes and role checks", () => {
  it("refuses a read-only token on write and manager tools with 403 and WWW-Authenticate on both protocol versions", async () => {
    for (const version of [modern, legacy]) {
      expect((await callTool(readOnlyToken, "list_stock", {}, version)).isError).not.toBe(true);

      const writeRefused = await fetchWorker(mcpRequest(readOnlyToken, "tools/call", {
        name: "record_stock_movement",
        arguments: { productId: 1, quantityDelta: 1, reason: "adjustment" },
      }, version));
      expect(writeRefused.status, `write ${version}`).toBe(403);
      expect(writeRefused.headers.get("access-control-expose-headers"), `write ${version}`).toBe("WWW-Authenticate");
      const writeChallenge = writeRefused.headers.get("www-authenticate") ?? "";
      expect(writeChallenge, `write ${version}`).toContain('error="insufficient_scope"');
      expect(writeChallenge, `write ${version}`).toContain(scopes.write);

      const managerRefused = await fetchWorker(mcpRequest(writeToken, "tools/call", {
        name: "cancel_purchase_order",
        arguments: { poId: 1001 },
      }, version));
      expect(managerRefused.status, `manager ${version}`).toBe(403);
      const managerChallenge = managerRefused.headers.get("www-authenticate") ?? "";
      expect(managerChallenge, `manager ${version}`).toContain('error="insufficient_scope"');
      expect(managerChallenge, `manager ${version}`).toContain(scopes.admin);
    }
  });

  it("enforces live D1 manager role checks even when a staff token carries company:admin", async () => {
    expect(String(claimsOf(staffWithAdminScope.token).scope)).toContain(scopes.admin);
    for (const [name, args] of [
      ["list_company_members", {}],
      ["list_audit_log", {}],
      ["invite_member", { email: "new@example.com", role: "staff" }],
      ["remove_member", { email: "someone@example.com" }],
      ["approve_purchase_order", { poId: 1001 }],
      ["cancel_purchase_order", { poId: 1001 }],
      ["update_company_settings", { currency: "EUR" }],
      ["update_playbook", { orderWindow: "Fridays" }],
      ["save_location", { code: "STAFF", name: "Staff Depot" }],
      ["save_supplier", { name: "Staff Supplier", contactEmail: "s@example.com", leadTimeDays: 3 }],
      ["save_product", { sku: "STF-01", name: "Staff Item", category: "Misc", reorderPoint: 5, reorderQuantity: 10 }],
    ] as const) {
      const reply = await callTool(staffWithAdminScope, name, args);
      expect(reply.isError, name).toBe(true);
      expect(reply.content[0].text, name).toContain("403 Forbidden");
    }
  });

  it("requires a known scope for every registered tool and rejects a new tool without readOnlyHint", async () => {
    const server = createServer(env, { ...ada, role: "manager" });
    expect(() => server.registerTool("mystery_tool", {
      title: "Mystery",
      inputSchema: z.strictObject({}),
    }, async () => ({ content: [{ type: "text", text: "nope" }] }))).toThrow(/readOnlyHint/);
    expect(() => scopeForTool("mystery_tool", undefined)).toThrow(/readOnlyHint/);

    const { tools } = (await rpc(ada, "tools/list")).result as { tools: { name: string; annotations?: { readOnlyHint?: boolean } }[] };
    for (const { name, annotations } of tools) {
      const expectedScope = scopeForTool(name, annotations);
      if (managerTools.has(name)) expect(expectedScope, name).toBe(scopes.admin);
      const response = await fetchWorker(mcpRequest(bareToolsToken, "tools/call", { name, arguments: {} }));
      expect(response.status, name).toBe(403);
      expect(response.headers.get("www-authenticate"), name).toContain(expectedScope);
    }
  });

  it("refuses a token without inventory:read on private skills while keeping static widgets and shared skill readable", async () => {
    const protectedRequests: [string, Record<string, unknown>][] = [
      ["skills/list", {}],
      ["skills/get", { uri: playbookSkillUri }],
      ["resources/read", { uri: playbookSkillUri }],
    ];

    for (const version of [modern, legacy]) {
      for (const [method, params] of protectedRequests) {
        const response = await fetchWorker(mcpRequest(bareToolsToken, method, params, version));
        expect(response.status, `${method} ${version}`).toBe(403);
        expect(response.headers.get("www-authenticate"), `${method} ${version}`).toContain(scopes.read);
      }

      const widgetReply = await rpc(bareToolsToken, "resources/read", { uri: "ui://stockroom/stock-table.html" }, version);
      expect(widgetReply.error, `widget ${version}`).toBeUndefined();
      const sharedRead = await rpc(bareToolsToken, "resources/read", { uri: sharedSkillUri }, version);
      expect(sharedRead.error, `shared read ${version}`).toBeUndefined();

      const skillsOk = await rpc(readOnlyToken, "skills/list", {}, version);
      expect(skillsOk.result.skills.map(({ uri }: { uri: string }) => uri), `skills ok ${version}`).toContain(playbookSkillUri);
      const playbookOk = await rpc(readOnlyToken, "resources/read", { uri: playbookSkillUri }, version);
      expect(playbookOk.result.contents[0].text, `playbook ok ${version}`).toContain("Ada bulk MOQ");
    }
  });
});
