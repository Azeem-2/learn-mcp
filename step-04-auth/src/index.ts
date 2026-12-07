import { requireMcpAuth } from "@better-auth/mcp";
import { createMcpHandler } from "agents/mcp/server";
import type { StatelessMcpHandler } from "agents/mcp/server";
import { env } from "cloudflare:workers";
import { createAuth, mcpResource, mcpScope } from "./auth";
import { identityOf, resolveIdentity } from "./identity";
import type { Identity } from "./identity";
import { authPage } from "./pages";
import { createServer } from "./server";

// Each handler has its own event bus, and a change notice reaches every stream open on that bus.
// One handler per person and company keeps a colleague or another company from seeing the notice.
const handlers = new Map<string, StatelessMcpHandler>();
const maxHandlers = 500;

function handlerFor({ orgId, userId }: Identity) {
  const key = JSON.stringify([orgId, userId]);
  let handler = handlers.get(key);
  if (!handler) {
    const created: StatelessMcpHandler = createMcpHandler(
      (context) => createServer(env, identityOf(context), () => created.notify.resourcesChanged()),
      { route: "/mcp" },
    );
    handler = created;
    // The oldest entry goes first. Its open streams only miss refresh hints.
    if (handlers.size >= maxHandlers) handlers.delete(handlers.keys().next().value!);
    handlers.set(key, handler);
  }
  return handler;
}

// Answers CORS preflights, which browsers send without a token.
const preflight = createMcpHandler(() => { throw new Error("Preflight requests never reach a server."); }, { route: "/mcp" });

// Browser-based clients must be able to read the sign-in challenge.
function readableByBrowsers(response: Response) {
  if (response.status !== 401 && response.status !== 403) return response;
  const headers = new Headers(response.headers);
  headers.set("access-control-allow-origin", "*");
  headers.set("access-control-expose-headers", "WWW-Authenticate");
  return new Response(response.body, { status: response.status, headers });
}

const refusal = (status: number, message: string) =>
  Response.json({ jsonrpc: "2.0", id: null, error: { code: -32001, message } }, { status });

async function serveMcp(request: Request, auth: ReturnType<typeof createAuth>) {
  if (request.method === "OPTIONS") return preflight.fetch(request);
  // Checks the token's signature, issuer, audience, expiry and scope before anything else runs.
  const guarded = requireMcpAuth(auth, async (verifiedRequest, claims) => {
    let identity;
    try {
      identity = await resolveIdentity(env.AUTH_DB, claims);
    } catch (error) {
      // Raw database errors can contain connection details.
      console.error("Identity lookup failed", { errorType: error instanceof Error ? error.name : typeof error });
      return refusal(503, "The server can't check your company right now. Try again shortly.");
    }
    if (!identity) return refusal(403, "You no longer belong to this company. Reconnect and choose another.");
    return handlerFor(identity).fetch(verifiedRequest, {
      authInfo: { token: "", clientId: String(claims.azp), scopes: String(claims.scope).split(" "), expiresAt: claims.exp, extra: { identity } },
    });
  }, { resource: mcpResource(env), requiredScopes: [mcpScope] });
  return readableByBrowsers(await guarded(request));
}

export default {
  async fetch(request: Request) {
    const { pathname } = new URL(request.url);
    if (pathname.startsWith("/api/auth/") || pathname.startsWith("/.well-known/")) return createAuth(env).handler(request);
    if (pathname === "/mcp") return serveMcp(request, createAuth(env));
    const page = request.method === "GET" ? authPage(pathname) : null;
    return page ?? new Response("Not Found", { status: 404 });
  },
} satisfies ExportedHandler<Env>;
