import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { copyDemo } from "../../scripts/copy-demo";
import { createAuth, mcpScope, mcpScopes, scopes } from "../../src/auth";
import { adminTools, createServer, scopeForTool } from "../../src/server";
import { playbookSkillUri, sharedSkillUri } from "../../src/skills";
import { callTool, legacy, mcpRequest, modern, rpc, tasksCapabilities } from "../mcp-http";
import { claimsOf, connect, fetchWorker, origin } from "../oauth";
import type { Person } from "../oauth";
import { urls } from "../sql";

let ada: Person;
let readOnlyToken: Person;
let writeToken: Person;
let bareToolsToken: Person;
let memberWithAdminScope: Person;

const join = (orgId: string, userId: string, role: string) => env.AUTH_DB
  .prepare("INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)")
  .bind(crypto.randomUUID(), orgId, userId, role, new Date().toISOString()).run();

beforeAll(async () => {
  ada = await connect("Ada");
  await copyDemo(urls.owner, ada.orgId);
  await callTool(ada, "update_company_playbook", { monthlyTarget: 50000, productTerms: ["Ada bulk crate"] });

  readOnlyToken = await connect("Ada", { browser: ada.browser, orgId: ada.orgId, scope: `openid ${mcpScope} ${scopes.read}` });
  writeToken = await connect("Ada", { browser: ada.browser, orgId: ada.orgId, scope: `openid ${mcpScope} ${scopes.read} ${scopes.write}` });
  bareToolsToken = await connect("Ada", { browser: ada.browser, orgId: ada.orgId, scope: `openid ${mcpScope}` });

  const rawMember = await connect("Member");
  await join(ada.orgId, rawMember.userId, "member");
  // Even when a member's token carries company:admin, the live database role check must still refuse admin tools.
  memberWithAdminScope = await connect("Member", { browser: rawMember.browser, orgId: ada.orgId });
});

describe("token verification and metadata", () => {
  async function signed(change: Record<string, unknown>) {
    const { token } = await createAuth(env).api.signJWT({ body: { payload: { ...claimsOf(ada.token), ...change } } });
    return token;
  }

  it("advertises all tool scopes in protected resource metadata", async () => {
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
        const response = await fetchWorker(mcpRequest({ token }, "tools/call", { name: "list_catalog", arguments: {} }, version));
        expect(response.status, `${label} ${version}`).toBe(401);
        expect(response.headers.get("www-authenticate"), `${label} ${version}`).toContain("resource_metadata=");
        expect(response.headers.get("access-control-expose-headers"), `${label} ${version}`).toBe("WWW-Authenticate");
      }
    }
  });
});

describe("per-tool scopes", () => {
  it("refuses a read-only token on write and admin tools with 403 and WWW-Authenticate on both protocol versions", async () => {
    for (const version of [modern, legacy]) {
      // Read-only tool succeeds with sales:read.
      expect((await callTool(readOnlyToken, "list_catalog", {}, version)).isError).not.toBe(true);

      // Write tool returns 403 naming sales:write and resource_metadata.
      const writeRefused = await fetchWorker(mcpRequest(readOnlyToken, "tools/call", {
        name: "create_order",
        arguments: { customerId: 1, items: [{ productId: 1, quantity: 1 }] },
      }, version));
      expect(writeRefused.status, `write ${version}`).toBe(403);
      expect(writeRefused.headers.get("access-control-expose-headers"), `write ${version}`).toBe("WWW-Authenticate");
      const writeChallenge = writeRefused.headers.get("www-authenticate") ?? "";
      expect(writeChallenge, `write ${version}`).toContain('error="insufficient_scope"');
      expect(writeChallenge, `write ${version}`).toContain(scopes.write);
      expect(writeChallenge, `write ${version}`).toContain(`${origin}/.well-known/oauth-protected-resource/mcp`);

      // Admin tool returns 403 naming company:admin even for a token with sales:write.
      const adminRefused = await fetchWorker(mcpRequest(writeToken, "tools/call", {
        name: "cancel_order",
        arguments: { orderId: 1001 },
      }, version));
      expect(adminRefused.status, `admin ${version}`).toBe(403);
      expect(adminRefused.headers.get("access-control-expose-headers"), `admin ${version}`).toBe("WWW-Authenticate");
      const adminChallenge = adminRefused.headers.get("www-authenticate") ?? "";
      expect(adminChallenge, `admin ${version}`).toContain('error="insufficient_scope"');
      expect(adminChallenge, `admin ${version}`).toContain(scopes.admin);
      expect(adminChallenge, `admin ${version}`).toContain(`${origin}/.well-known/oauth-protected-resource/mcp`);
    }
  });

  it("enforces database role checks even when the token carries company:admin", async () => {
    expect(String(claimsOf(memberWithAdminScope.token).scope)).toContain(scopes.admin);
    for (const [name, args] of [
      ["list_company_members", {}],
      ["list_audit_log", {}],
      ["cancel_order", { orderId: 1001 }],
      ["update_company_settings", { currency: "EUR" }],
    ] as const) {
      const reply = await callTool(memberWithAdminScope, name, args);
      expect(reply.isError, name).toBe(true);
      expect(reply.content[0].text, name).toContain("403 Forbidden");
    }
  });

  it("requires a known scope for every registered tool and rejects a new tool without readOnlyHint", async () => {
    // Registering a tool without annotations.readOnlyHint must fail immediately so a new tool can't skip scopes.
    const server = createServer(env, { ...ada, role: "admin", tier: "shared", database: "HYPERDRIVE" });
    expect(() => server.registerTool("mystery_tool", {
      title: "Mystery",
      inputSchema: z.strictObject({}),
    }, async () => ({ content: [{ type: "text", text: "nope" }] }))).toThrow(/readOnlyHint/);
    expect(() => scopeForTool("mystery_tool", undefined)).toThrow(/readOnlyHint/);

    // Every tool returned by tools/list must refuse a token that has only mcp:tools (no tool scope).
    const { tools } = (await rpc(ada, "tools/list")).result as { tools: { name: string; annotations?: { readOnlyHint?: boolean } }[] };
    for (const { name, annotations } of tools) {
      const expectedScope = scopeForTool(name, annotations);
      if (adminTools.has(name)) expect(expectedScope, name).toBe(scopes.admin);
      const response = await fetchWorker(mcpRequest(bareToolsToken, "tools/call", { name, arguments: {} }));
      expect(response.status, name).toBe(403);
      expect(response.headers.get("www-authenticate"), name).toContain(expectedScope);
    }
  });

  it("refuses a token without sales:read on events, tasks, company skills and company resources with 403 on both protocol versions", async () => {
    const taskId = crypto.randomUUID();
    const secret = `whsec_${btoa("0123456789abcdef0123456789abcdef")}`;
    const protectedRequests: [string, Record<string, unknown>, Record<string, unknown>?][] = [
      ["events/poll", { name: "order.created", cursor: null }],
      ["events/subscribe", { name: "order.created", delivery: { mode: "webhook", url: "https://hooks.example.com/events", secret } }],
      ["tasks/get", { taskId }, tasksCapabilities],
      ["tasks/update", { taskId, inputResponses: {} }, tasksCapabilities],
      ["tasks/cancel", { taskId }, tasksCapabilities],
      ["skills/list", {}],
      ["skills/get", { uri: playbookSkillUri }],
      ["resources/read", { uri: playbookSkillUri }],
    ];

    for (const version of [modern, legacy]) {
      for (const [method, params, caps] of protectedRequests) {
        const response = await fetchWorker(mcpRequest(bareToolsToken, method, params, version, 1, caps ?? {}));
        expect(response.status, `${method} ${version}`).toBe(403);
        expect(response.headers.get("access-control-expose-headers"), `${method} ${version}`).toBe("WWW-Authenticate");
        const challenge = response.headers.get("www-authenticate") ?? "";
        expect(challenge, `${method} ${version}`).toContain('error="insufficient_scope"');
        expect(challenge, `${method} ${version}`).toContain(scopes.read);
        expect(challenge, `${method} ${version}`).toContain(`${origin}/.well-known/oauth-protected-resource/mcp`);
      }

      // Static resources with no company data remain readable without sales:read.
      const widgetReply = await rpc(bareToolsToken, "resources/read", { uri: "ui://stockroom/orders-table.html" }, version);
      expect(widgetReply.error, `widget ${version}`).toBeUndefined();
      const sharedRead = await rpc(bareToolsToken, "resources/read", { uri: sharedSkillUri }, version);
      expect(sharedRead.error, `shared read ${version}`).toBeUndefined();
      const sharedGet = await rpc(bareToolsToken, "skills/get", { uri: sharedSkillUri }, version);
      expect(sharedGet.error, `shared get ${version}`).toBeUndefined();

      // A token carrying sales:read succeeds on company data reads.
      const pollOk = await rpc(readOnlyToken, "events/poll", { name: "order.created", cursor: null }, version);
      expect(pollOk.error, `poll ok ${version}`).toBeUndefined();
      const skillsOk = await rpc(readOnlyToken, "skills/list", {}, version);
      expect(skillsOk.result.skills.map(({ uri }: { uri: string }) => uri), `skills ok ${version}`).toContain(playbookSkillUri);
      const playbookOk = await rpc(readOnlyToken, "resources/read", { uri: playbookSkillUri }, version);
      expect(playbookOk.result.contents[0].text, `playbook ok ${version}`).toContain("Ada bulk crate");
    }
  });
});
