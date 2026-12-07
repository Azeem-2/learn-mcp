import { env } from "cloudflare:workers";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createAuth } from "../src/auth";
import { fetchClientMetadata, isAllowedMetadataUrl } from "../src/client-metadata";
import { actAs, legacy, mcpRequest, modern, readRpc } from "./mcp-http";
import { authorize, authorizeUrl, Browser, claimsOf, connect, exchange, fetchWorker, origin, random, redirectUri, registerClient, signedQuery } from "./oauth";
import type { Person } from "./oauth";

type ToolResult = { isError?: boolean; content: { text: string }[]; structuredContent?: any };
const fixture = { accountName: "Fictional Harbor Foods", title: "Private", body: "Only the owner reads this." };
let ada: Person;
let ben: Person;

async function rpc(person: { token: string }, method: string, params = {}, version = modern) {
  actAs(person);
  const response = await fetchWorker(mcpRequest(1, method, params, version));
  expect(response.status).toBe(200);
  return readRpc<{ result?: any; error?: { code: number; message: string } }>(response);
}

async function tool(person: { token: string }, name: string, args = {}): Promise<ToolResult> {
  return (await rpc(person, "tools/call", { name, arguments: args })).result;
}

async function status(token: string, version = modern) {
  actAs({ token });
  const response = await fetchWorker(mcpRequest(1, "tools/list", {}, version));
  await response.body?.cancel();
  return response.status;
}

const addMember = (orgId: string, userId: string, role: string) => env.AUTH_DB
  .prepare("INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)")
  .bind(crypto.randomUUID(), orgId, userId, role, new Date().toISOString()).run();
const removeMember = (orgId: string, userId: string) => env.AUTH_DB
  .prepare("DELETE FROM member WHERE organizationId = ? AND userId = ?").bind(orgId, userId).run();

beforeAll(async () => {
  ada = await connect("Ada");
  ben = await connect("Ben");
});
afterEach(() => vi.restoreAllMocks());

describe("discovery and the sign-in challenge", () => {
  it("answers a request without a token with a challenge that leads to the OAuth server", async () => {
    for (const version of [modern, legacy]) {
      const request = mcpRequest(1, "tools/list", {}, version);
      request.headers.delete("authorization");
      const response = await fetchWorker(request);
      expect(response.status).toBe(401);
      expect(response.headers.get("access-control-expose-headers")).toBe("WWW-Authenticate");
      const metadataUrl = response.headers.get("www-authenticate")!.match(/resource_metadata="([^"]+)"/)![1];
      const resource = await (await fetchWorker(new Request(metadataUrl))).json<any>();
      expect(resource).toMatchObject({ resource: `${origin}/mcp`, authorization_servers: [`${origin}/api/auth`] });
    }
    const server = await (await fetchWorker(new Request(`${origin}/.well-known/oauth-authorization-server/api/auth`))).json<any>();
    expect(server).toMatchObject({
      issuer: `${origin}/api/auth`, client_id_metadata_document_supported: true, code_challenge_methods_supported: ["S256"],
      registration_endpoint: `${origin}/api/auth/oauth2/register`,
    });
  });

  it("answers browser preflights, which carry no token", async () => {
    const response = await fetchWorker(new Request(`${origin}/mcp`, { method: "OPTIONS", headers: { host: "localhost", origin } }));
    expect(response.status).toBe(200);
    expect(response.headers.get("access-control-allow-headers")).toContain("Authorization");
  });

  it("serves the sign-in pages so they can't be framed or run injected scripts", async () => {
    for (const path of ["/sign-in", "/choose-company", "/consent"]) {
      const response = await fetchWorker(new Request(origin + path));
      expect(response.headers.get("content-security-policy")).toMatch(/default-src 'none'.*frame-ancestors 'none'/);
      expect(await response.text()).not.toContain("innerHTML");
    }
  });
});

describe("token validation", () => {
  // Signed with the server's own key, so only the claim under test can be the reason for a refusal.
  async function signed(change: Record<string, unknown>) {
    const { token } = await createAuth(env).api.signJWT({ body: { payload: { ...claimsOf(ada.token), ...change } } });
    return token;
  }

  it("accepts a correct token and refuses an expired one, another audience, another issuer and a token without a client", async () => {
    const now = Math.floor(Date.now() / 1000);
    expect(await status(ada.token)).toBe(200);
    expect(await status(await signed({}))).toBe(200);
    expect(await status(await signed({ iat: now - 7200, exp: now - 3600 }))).toBe(401);
    expect(await status(await signed({ aud: "https://other.example/mcp" }))).toBe(401);
    expect(await status(await signed({ iss: "https://evil.example" }))).toBe(401);
    expect(await status(await signed({ azp: undefined }))).toBe(401);
  });

  it("refuses a missing, malformed, altered or unsigned token on both protocol versions", async () => {
    const [header, payload, signature] = ada.token.split(".");
    const forged = btoa(JSON.stringify({ ...claimsOf(ada.token), sub: ben.userId })).replace(/=+$/, "");
    const none = btoa(JSON.stringify({ alg: "none" })).replace(/=+$/, "");
    for (const version of [modern, legacy]) {
      for (const token of ["", "garbage", `${header}.${forged}.${signature}`, `${none}.${payload}.`]) {
        expect(await status(token, version), token.slice(0, 20)).toBe(401);
      }
    }
  });

  it("refuses a token without the tools scope and names the scope to ask for", async () => {
    const limited = await connect("Limited", { scope: "openid" });
    actAs(limited);
    const response = await fetchWorker(mcpRequest(1, "tools/list"));
    expect(response.status).toBe(403);
    expect(response.headers.get("www-authenticate")).toMatch(/insufficient_scope.*mcp:tools/);
  });
});

describe("the OAuth flow", () => {
  async function codeFor(clientId: string, verifier: string) {
    return (await authorize(ada.browser, clientId, verifier, null)).searchParams.get("code")!;
  }

  it("requires the right PKCE verifier and accepts a code once", async () => {
    const clientId = await registerClient();
    const verifier = random();
    const fields = { grant_type: "authorization_code", redirect_uri: redirectUri, client_id: clientId };
    expect((await exchange({ ...fields, code: await codeFor(clientId, verifier), code_verifier: random() })).ok).toBe(false);
    const code = await codeFor(clientId, verifier);
    expect((await exchange({ ...fields, code, code_verifier: verifier })).ok).toBe(true);
    expect((await exchange({ ...fields, code, code_verifier: verifier })).ok).toBe(false);
  });

  it("registers web and desktop callbacks, but not an unencrypted web address", async () => {
    for (const callback of ["https://claude.ai/api/mcp/auth_callback", "http://localhost:6274/oauth/callback"]) {
      expect(await registerClient(callback)).toBeTruthy();
    }
    await expect(registerClient("http://evil.example/callback")).rejects.toThrow("invalid_redirect_uri");
  });

  it("never redirects to an unregistered address and refuses a request without PKCE", async () => {
    const clientId = await registerClient();
    const visit = async (overrides: Record<string, string>) => {
      const response = await ada.browser.fetch(await authorizeUrl(clientId, random(), overrides));
      return new URL(response.headers.get("location") ?? (await response.json<{ url: string }>()).url, origin);
    };
    expect((await visit({})).pathname).toBe("/choose-company");
    expect((await visit({ redirect_uri: "https://evil.example/callback" })).host).toBe("localhost");
    expect((await visit({ code_challenge: "", code_challenge_method: "" })).searchParams.get("error")).toBe("invalid_request");
  });

  it("grants only the company the consent page named", async () => {
    await addMember(ben.orgId, ada.userId, "member");
    const start = await ada.browser.fetch(await authorizeUrl(await registerClient(), random()));
    let next = start.headers.get("location") ?? (await start.json<{ url: string }>()).url;
    await ada.browser.json("/api/auth/organization/set-active", { organizationId: ben.orgId });
    next = (await ada.browser.json("/api/auth/oauth2/continue", { postLogin: true, oauth_query: signedQuery(next) })).url;
    await ada.browser.json("/api/auth/organization/set-active", { organizationId: ada.orgId }); // In another tab.
    const consent = { accept: true, oauth_query: signedQuery(next) };
    expect((await ada.browser.fetch("/api/auth/oauth2/consent", consent, { "x-company": ben.orgId })).status).toBe(409);
    expect((await ada.browser.fetch("/api/auth/oauth2/consent", consent)).status).toBe(409);
    await removeMember(ben.orgId, ada.userId);
  });

  it("ends a connection when the user disconnects the app or changes their password", async () => {
    const eve = await connect("Eve");
    const refresh = async (person: Person) => {
      const response = await exchange({ grant_type: "refresh_token", refresh_token: person.refreshToken!, client_id: person.clientId });
      if (response.ok) person.refreshToken = (await response.json<{ refresh_token: string }>()).refresh_token;
      return response.ok;
    };
    expect(await refresh(eve)).toBe(true);
    const [{ id }] = await eve.browser.json("/api/auth/oauth2/get-consents") as unknown as { id: string }[];
    expect((await eve.browser.fetch("/api/auth/oauth2/delete-consent", { id })).ok).toBe(true);
    expect(await refresh(eve)).toBe(false);
    const again = await connect("Eve", { browser: eve.browser });
    expect(await refresh(again)).toBe(true);
    await eve.browser.json("/api/auth/change-password", { currentPassword: "a-long-test-password", newPassword: "another-long-password" });
    expect(await refresh(again)).toBe(false);
  });

  it("doesn't call addresses chosen by an anonymous client, or issue session tokens", async () => {
    const response = await fetchWorker(new Request(`${origin}/api/auth/oauth2/register`, {
      method: "POST", headers: { host: "localhost", "content-type": "application/json", "cf-connecting-ip": "192.0.2.1" },
      body: JSON.stringify({ redirect_uris: [redirectUri], token_endpoint_auth_method: "none", backchannel_logout_uri: "https://internal.example/" }),
    }));
    expect(await response.text()).toContain("backchannel_logout_uri is not supported");
    expect((await ada.browser.fetch("/api/auth/token")).status).toBe(404);
  });

  it("refuses an altered sign-in request and a company the person doesn't belong to", async () => {
    const start = await ada.browser.fetch(await authorizeUrl(await registerClient(), random()));
    const next = start.headers.get("location") ?? (await start.json<{ url: string }>()).url;
    expect(new URL(next, origin).pathname).toBe("/choose-company");
    const altered = signedQuery(next).replace("test-state", "other-state");
    expect((await ada.browser.fetch("/api/auth/oauth2/continue", { postLogin: true, oauth_query: altered })).status).toBe(400);
    expect((await ada.browser.fetch("/api/auth/organization/set-active", { organizationId: ben.orgId })).ok).toBe(false);
  });
});

describe("one person's notes stay theirs", () => {
  it("hides a note from another person through every tool and resource path", async () => {
    const { note } = (await tool(ada, "create_note", fixture)).structuredContent;
    const uri = `note://${note.id}`;
    for (const version of [modern, legacy]) {
      expect((await rpc(ben, "resources/read", { uri }, version)).error?.code).toBe(-32602);
      expect((await rpc(ben, "resources/list", {}, version)).result.resources).toEqual([]);
    }
    expect((await tool(ben, "list_notes")).structuredContent.notes).toEqual([]);
    for (const name of ["get_note", "delete_note"]) expect((await tool(ben, name, { id: note.id })).isError).toBe(true);
    expect((await tool(ada, "get_note", { id: note.id })).structuredContent.note.body).toBe(fixture.body);
    expect(await env.NOTES.get(`${ada.prefix}${note.id}`)).not.toBeNull();
  });

  it("keeps colleagues' notes apart, and one person's notes apart between companies", async () => {
    await addMember(ada.orgId, ben.userId, "member");
    const benAtAda = await connect("Ben", { browser: ben.browser, orgId: ada.orgId });
    expect(benAtAda).toMatchObject({ userId: ben.userId, orgId: ada.orgId });
    const shared = (await tool(benAtAda, "create_note", fixture)).structuredContent.note;
    expect((await tool(ben, "get_note", { id: shared.id })).isError).toBe(true);
    expect((await tool(ada, "get_note", { id: shared.id })).isError).toBe(true);
    await removeMember(ada.orgId, ben.userId);
  });

  it("refuses identity supplied as a tool argument", async () => {
    const result = await tool(ben, "list_notes", { orgId: ada.orgId, userId: ada.userId });
    expect(result.isError).toBe(true);
  });

  it("ignores another person's list cursor", async () => {
    for (let index = 0; index < 3; index++) await tool(ada, "create_note", { ...fixture, title: `Page ${index}` });
    const { nextCursor } = (await tool(ada, "list_notes", { limit: 1 })).structuredContent;
    expect(JSON.stringify(await tool(ben, "list_notes", { limit: 25, cursor: nextCursor }))).not.toContain("Page");
  });

  it("keeps identities apart across 20 concurrent requests", async () => {
    const own = await Promise.all([ada, ben].map(async (person) => (await tool(person, "create_note", { ...fixture, body: person.userId })).structuredContent.note.id));
    const replies = await Promise.all(Array.from({ length: 20 }, (_, index) => {
      const person = [ada, ben][index % 2];
      return tool(person, "get_note", { id: own[index % 2] });
    }));
    replies.forEach((reply, index) => expect(reply.structuredContent.note.body).toBe([ada, ben][index % 2].userId));
  });
});

describe("company roles", () => {
  it("lets an admin list only their own company and applies a demotion to the next call", async () => {
    await addMember(ada.orgId, ben.userId, "member");
    const asMember = await connect("Ben", { browser: ben.browser, orgId: ada.orgId });
    const refused = await tool(asMember, "list_company_members");
    expect(refused).toMatchObject({ isError: true, content: [{ text: expect.stringContaining("403 Forbidden") }] });
    const { members } = (await tool(ada, "list_company_members")).structuredContent;
    expect(members.map((member: { userId: string }) => member.userId).sort()).toEqual([ada.userId, ben.userId].sort());
    expect((await tool(ben, "list_company_members")).structuredContent.members).toHaveLength(1);

    await env.AUTH_DB.prepare("UPDATE member SET role = 'member' WHERE organizationId = ?").bind(ada.orgId).run();
    expect((await tool(ada, "list_company_members")).isError).toBe(true);
    await env.AUTH_DB.prepare("UPDATE member SET role = 'admin' WHERE organizationId = ? AND userId = ?").bind(ada.orgId, ada.userId).run();
    await removeMember(ada.orgId, ben.userId);
  });

  it("hides the member list from plain members in the browser too", async () => {
    await addMember(ada.orgId, ben.userId, "member");
    for (const path of ["list-members", "get-full-organization", "list-invitations"]) {
      const response = await ben.browser.fetch(`/api/auth/organization/${path}?organizationId=${ada.orgId}`);
      expect(response.ok, path).toBe(false);
    }
    await removeMember(ada.orgId, ben.userId);
  });

  it("refuses an invitation from someone who is no longer an admin", async () => {
    await addMember(ada.orgId, ben.userId, "admin");
    const invite = async (person: Person) => {
      const email = `invited-${random().slice(0, 8).toLowerCase()}@example.com`;
      const invitation = await person.browser.json("/api/auth/organization/invite-member", { email, role: "admin", organizationId: ada.orgId });
      const guest = new Browser();
      await guest.json("/api/auth/sign-up/email", { email, name: "Guest", password: "a-long-test-password" });
      return () => guest.fetch("/api/auth/organization/accept-invitation", { invitationId: invitation.id });
    };
    const acceptFromBen = await invite(ben);
    const acceptFromAda = await invite(ada);
    await removeMember(ada.orgId, ben.userId);
    expect((await acceptFromBen()).status).toBe(403);
    expect((await acceptFromAda()).status).toBe(200);
    await env.AUTH_DB.prepare("DELETE FROM member WHERE organizationId = ? AND userId <> ?").bind(ada.orgId, ada.userId).run();
  });

  it("ends spare invitations when someone leaves a company", async () => {
    const cara = await connect("Cara");
    await env.AUTH_DB.prepare("UPDATE user SET emailVerified = 1 WHERE id = ?").bind(cara.userId).run();
    const spare = crypto.randomUUID();
    await env.AUTH_DB.prepare(`INSERT INTO invitation (id, organizationId, email, role, status, expiresAt, createdAt, inviterId)
      SELECT ?1, ?2, email, 'admin', 'pending', ?3, ?3, ?4 FROM user WHERE id = ?5`)
      .bind(spare, ada.orgId, new Date(Date.now() + 86_400_000).toISOString(), ada.userId, cara.userId).run();
    await addMember(ada.orgId, cara.userId, "admin");
    await removeMember(ada.orgId, cara.userId);
    expect((await cara.browser.fetch("/api/auth/organization/accept-invitation", { invitationId: spare })).ok).toBe(false);
    expect(await env.AUTH_DB.prepare("SELECT 1 FROM member WHERE userId = ? AND organizationId = ?").bind(cara.userId, ada.orgId).first()).toBeNull();
  });

  it("closes the sign-in library's own ways to change members and roles", async () => {
    for (const path of ["leave", "remove-member", "update-member-role", "update"]) {
      const response = await ada.browser.fetch(`/api/auth/organization/${path}`, { organizationId: ada.orgId, memberId: ada.userId, role: ["member", "admin"], data: { name: "x" } });
      expect(response.status, path).toBe(404);
    }
  });

  it("answers 503 without details when the membership can't be checked", async () => {
    await env.AUTH_DB.prepare("ALTER TABLE member RENAME TO member_away").run();
    actAs(ada);
    const response = await fetchWorker(mcpRequest(1, "tools/list"));
    await env.AUTH_DB.prepare("ALTER TABLE member_away RENAME TO member").run();
    expect(response.status).toBe(503);
    expect(await response.text()).not.toMatch(/member_away|SQL|D1/);
  });

  it("ends access and token refresh as soon as someone is removed", async () => {
    await addMember(ada.orgId, ben.userId, "admin");
    const colleague = await connect("Ben", { browser: ben.browser, orgId: ada.orgId });
    expect(await status(colleague.token)).toBe(200);
    await removeMember(ada.orgId, ben.userId);
    expect(await status(colleague.token)).toBe(403);
    const refresh = { grant_type: "refresh_token", refresh_token: colleague.refreshToken!, client_id: colleague.clientId };
    expect((await exchange(refresh)).ok).toBe(false);
    expect((await exchange({ ...refresh, refresh_token: ben.refreshToken!, client_id: ben.clientId })).ok).toBe(true);
  });

  it("doesn't let someone back into a company they were removed from by signing in again", async () => {
    const cara = await connect("Cara");
    await removeMember(cara.orgId, cara.userId);
    const { email } = (await env.AUTH_DB.prepare("SELECT email FROM user WHERE id = ?").bind(cara.userId).first<{ email: string }>())!;
    await new Browser().json("/api/auth/sign-in/email", { email, password: "a-long-test-password" });
    expect(await env.AUTH_DB.prepare("SELECT 1 FROM member WHERE userId = ?").bind(cara.userId).first()).toBeNull();
  });
});

describe("client metadata documents", () => {
  const document = "https://chatgpt.com/oauth/client.json";

  it("allows only known publishers over HTTPS", () => {
    expect(isAllowedMetadataUrl(document)).toBe(true);
    for (const url of ["http://chatgpt.com/a", "https://chatgpt.com.evil.example/a", "https://user@chatgpt.com/a",
      "https://chatgpt.com:8443/a", "https://127.0.0.1/a", "not a url"]) expect(isAllowedMetadataUrl(url), url).toBe(false);
  });

  it.each([301, 302, 303, 307, 308])("refuses a %i redirect", async (code) => {
    const fetched = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: code, headers: { location: "http://169.254.169.254/" } }));
    await expect(fetchClientMetadata(document, { redirect: "error" })).rejects.toThrow("redirects");
    expect(fetched).toHaveBeenCalledExactlyOnceWith(document, expect.objectContaining({ redirect: "manual" }));
  });

  it("lets 304 Not Modified through and never fetches a host off the list", async () => {
    const fetched = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 304 }));
    expect((await fetchClientMetadata(document)).status).toBe(304);
    await expect(fetchClientMetadata("https://evil.example/client.json")).rejects.toThrow("not allowed");
    expect(fetched).toHaveBeenCalledTimes(1);
  });
});
