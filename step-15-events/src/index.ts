import { requireMcpAuth } from "@better-auth/mcp";
import { createMcpHandler } from "agents/mcp/server";
import { env } from "cloudflare:workers";
import { companyClaim, createAuth, mcpResource, mcpScope } from "./auth";
import { authPage } from "./pages";
import { handleEventQueue, sweepUnsentEvents } from "./delivery";
import { eventsDlqName, eventsQueueName } from "./events";
import { handleImportQueue } from "./imports";
import { createServer } from "./server";
import { resolveTenant, tenantOf } from "./tenant";

const mcp = createMcpHandler((context) => createServer(env, tenantOf(context)), { route: "/mcp" });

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
  // Browsers send CORS preflights without a token.
  if (request.method === "OPTIONS") return mcp.fetch(request);
  // Checks the token's signature, issuer, audience, expiry and scope before anything else runs.
  const guarded = requireMcpAuth(auth, async (verifiedRequest, claims) => {
    let tenant;
    try {
      tenant = await resolveTenant(env, { orgId: claims[companyClaim], userId: claims.sub });
    } catch (error) {
      // Raw database errors can contain connection details.
      console.error("Tenant lookup failed", { errorType: error instanceof Error ? error.name : typeof error });
      return refusal(503, "The server can't check your company right now. Try again shortly.");
    }
    if (!tenant) return refusal(403, "You no longer belong to this company. Reconnect and choose another.");
    return mcp.fetch(verifiedRequest, {
      authInfo: { token: "", clientId: String(claims.azp), scopes: String(claims.scope).split(" "), expiresAt: claims.exp, extra: { tenant } },
    });
  }, { resource: mcpResource(env), requiredScopes: [mcpScope] });
  return readableByBrowsers(await guarded(request));
}

export { EventSubscriptions } from "./subscriptions";
export { GenerateSalesReport } from "./report-workflow";
export { UserState } from "./user-state";

export default {
  async fetch(request: Request) {
    const { pathname } = new URL(request.url);
    if (pathname.startsWith("/api/auth/") || pathname.startsWith("/.well-known/")) return createAuth(env).handler(request);
    if (pathname === "/mcp") return serveMcp(request, createAuth(env));
    const page = request.method === "GET" ? authPage(pathname) : null;
    return page ?? new Response("Not Found", { status: 404 });
  },
  async queue(batch: MessageBatch, workerEnv: Env) {
    if (batch.queue === eventsQueueName || batch.queue === eventsDlqName) {
      await handleEventQueue(batch, workerEnv);
      return;
    }
    await handleImportQueue(batch, workerEnv);
  },
  async scheduled(_controller: ScheduledController, workerEnv: Env) {
    await sweepUnsentEvents(workerEnv);
  },
} satisfies ExportedHandler<Env>;
