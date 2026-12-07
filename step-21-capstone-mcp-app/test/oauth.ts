import worker from "../src/index";

// Signs people in through the real OAuth flow, the way Claude and ChatGPT do.
export const origin = "http://localhost";
export const redirectUri = "https://client.example/callback";
export type Person = { token: string; refreshToken?: string; userId: string; orgId: string; clientId: string; browser: Browser };
type Json = Record<string, any>; // Test-only: each assertion checks the fields it reads.

export function fetchWorker(request: Request): Promise<Response> {
  return worker.fetch(request);
}

const base64url = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
export const random = () => base64url(crypto.getRandomValues(new Uint8Array(32)));
export async function challengeFor(verifier: string) {
  return base64url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))));
}

let people = 0;

// A browser that keeps cookies and, like the sign-in pages, posts back only the signed parameters.
export class Browser {
  #cookies = new Map<string, string>();
  #ip = `203.0.113.${++people}`;

  async fetch(path: string, body?: Json, headers: Record<string, string> = {}) {
    const response = await fetchWorker(new Request(new URL(path, origin), {
      method: body ? "POST" : "GET",
      redirect: "manual",
      headers: {
        host: "localhost", origin, accept: "application/json", "cf-connecting-ip": this.#ip,
        cookie: [...this.#cookies].map((pair) => pair.join("=")).join("; "),
        ...(body && { "content-type": "application/json" }),
        ...headers,
      },
      body: body && JSON.stringify(body),
    }));
    for (const cookie of response.headers.getSetCookie()) {
      const [pair] = cookie.split(";");
      this.#cookies.set(pair.slice(0, pair.indexOf("=")), pair.slice(pair.indexOf("=") + 1));
    }
    return response;
  }

  async json(path: string, body?: Json, headers?: Record<string, string>): Promise<Json> {
    const response = await this.fetch(path, body, headers);
    const text = await response.text();
    if (!response.ok) throw new Error(`${path} returned ${response.status}: ${text}`);
    return JSON.parse(text);
  }

  // The company the consent page shows.
  async company(): Promise<string> {
    return (await this.json("/api/auth/get-session")).session.activeOrganizationId;
  }
}

export function signedQuery(page: string) {
  const all = new URL(page, origin).searchParams;
  const names = new Set(all.getAll("ba_param"));
  const signed = new URLSearchParams();
  for (const [key, value] of all) if (key === "sig" || key === "ba_param" || names.has(key)) signed.append(key, value);
  return signed.toString();
}

export async function registerClient(callback = redirectUri) {
  const response = await fetchWorker(new Request(`${origin}/api/auth/oauth2/register`, {
    method: "POST",
    headers: { host: "localhost", "content-type": "application/json", "cf-connecting-ip": `198.51.100.${++people}` },
    body: JSON.stringify({ client_name: "Test client", redirect_uris: [callback], token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"], response_types: ["code"] }),
  }));
  if (!response.ok) throw new Error(`Registration failed: ${response.status} ${await response.text()}`);
  return (await response.json<{ client_id: string }>()).client_id;
}

export const defaultScope = "openid offline_access mcp:tools inventory:read inventory:write company:admin";

export async function authorizeUrl(clientId: string, verifier: string, overrides: Record<string, string> = {}) {
  const params = new URLSearchParams({
    response_type: "code", client_id: clientId, redirect_uri: redirectUri, state: "test-state",
    scope: defaultScope, resource: `${origin}/mcp`,
    code_challenge: await challengeFor(verifier), code_challenge_method: "S256", ...overrides,
  });
  return `/api/auth/oauth2/authorize?${params}`;
}

export async function exchange(fields: Record<string, string>) {
  return fetchWorker(new Request(`${origin}/api/auth/oauth2/token`, {
    method: "POST",
    headers: { host: "localhost", "content-type": "application/x-www-form-urlencoded", "cf-connecting-ip": `198.51.100.${++people}` },
    body: new URLSearchParams({ resource: `${origin}/mcp`, ...fields }),
  }));
}

export function claimsOf(token: string): Json {
  return JSON.parse(atob(token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/")));
}

// Runs the flow up to the authorization code. Pass a company to pick one other than the first.
export async function authorize(browser: Browser, clientId: string, verifier: string,
  credentials: { path: string; body: Json } | null, orgId?: string, scope?: string) {
  const start = await browser.fetch(await authorizeUrl(clientId, verifier, scope ? { scope } : {}));
  let next = start.headers.get("location") ?? (await start.json<{ url: string }>()).url;
  if (credentials) next = (await browser.json(`/api/auth${credentials.path}`, { ...credentials.body, oauth_query: signedQuery(next) })).url;
  if (new URL(next, origin).pathname === "/choose-company") {
    if (orgId) await browser.json("/api/auth/organization/set-active", { organizationId: orgId });
    next = (await browser.json("/api/auth/oauth2/continue", { postLogin: true, oauth_query: signedQuery(next) })).url;
  }
  if (new URL(next, origin).pathname === "/consent") {
    next = (await browser.json("/api/auth/oauth2/consent", { accept: true, oauth_query: signedQuery(next) }, { "x-company": await browser.company() })).url;
  }
  return new URL(next, origin);
}

export async function connect(name: string, options: { browser?: Browser; orgId?: string; scope?: string } = {}): Promise<Person> {
  const browser = options.browser ?? new Browser();
  const clientId = await registerClient();
  const verifier = random();
  const signUp = options.browser ? null : { path: "/sign-up/email", body: { name, email: `${name.toLowerCase()}-${random().slice(0, 8)}@example.com`, password: "a-long-test-password" } };
  const callback = await authorize(browser, clientId, verifier, signUp, options.orgId, options.scope);
  const code = callback.searchParams.get("code");
  if (!code) throw new Error(`No authorization code: ${callback}`);
  const response = await exchange({ grant_type: "authorization_code", code, redirect_uri: redirectUri, client_id: clientId, code_verifier: verifier });
  const tokens = await response.json<Json>();
  if (!response.ok) throw new Error(`Token exchange failed: ${JSON.stringify(tokens)}`);
  const { sub, org_id } = claimsOf(tokens.access_token);
  return { token: tokens.access_token, refreshToken: tokens.refresh_token, userId: sub, orgId: org_id, clientId, browser };
}
