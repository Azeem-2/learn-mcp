import { requireMcpAuth } from "@better-auth/mcp";
import { createMcpHandler } from "agents/mcp/server";
import { env } from "cloudflare:workers";
import pkg from "../package.json";
import { companyClaim, createAuth, mcpResource, mcpScope, mcpScopes } from "./auth";
import { handleStripeWebhook } from "./billing/webhook";
import { authPage } from "./pages";
import { handleEventQueue, sweepUnsentEvents } from "./delivery";
import { isEventsDlq, isEventsQueue } from "./events";
import { handleImportQueue } from "./imports";
import { createServer } from "./server";
import { resolveTenant, tenantOf } from "./tenant";

export const maxRequestBodyBytes = 1024 * 1024;

const mcp = createMcpHandler((context) => createServer(env, tenantOf(context)), {
  route: "/mcp",
  maxRequestBodySize: maxRequestBodyBytes,
});

// Browser-based clients must be able to read the sign-in challenge.
function readableByBrowsers(response: Response) {
  if (response.status !== 401 && response.status !== 403) return response;
  const headers = new Headers(response.headers);
  headers.set("access-control-allow-origin", "*");
  headers.set("access-control-expose-headers", "WWW-Authenticate");
  return new Response(response.body, { status: response.status, headers });
}

const refusal = (status: number, message: string, code = -32001) =>
  Response.json({ jsonrpc: "2.0", id: null, error: { code, message } }, { status });

// Enforces the 1 MB request body limit before any JSON parsing on both modern and legacy paths.
async function boundRequestBody(request: Request): Promise<Request | Response> {
  const declaredHeader = request.headers.get("content-length");
  if (declaredHeader !== null) {
    const declared = Number(declaredHeader);
    if (!Number.isFinite(declared) || declared < 0) return refusal(400, "Invalid Content-Length header.", -32600);
    if (declared > maxRequestBodyBytes) {
      return refusal(413, `Payload Too Large: request body must not exceed ${maxRequestBodyBytes} bytes.`, -32000);
    }
  }
  if (request.body === null) return request;
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxRequestBodyBytes) {
        await reader.cancel().catch(() => {});
        return refusal(413, `Payload Too Large: request body must not exceed ${maxRequestBodyBytes} bytes.`, -32000);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  const contentType = request.headers.get("content-type") ?? "";
  const body = contentType.startsWith("application/x-www-form-urlencoded")
    ? new TextDecoder().decode(combined)
    : combined;
  return new Request(request.url, { method: request.method, headers: request.headers, body });
}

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
    const resource = mcpResource(env);
    return mcp.fetch(verifiedRequest, {
      authInfo: {
        // Never forward the caller's raw bearer token into handlers or downstream services.
        token: "",
        clientId: String(claims.azp),
        scopes: String(claims.scope ?? "").split(" ").filter(Boolean),
        expiresAt: claims.exp,
        resource: new URL(resource),
        extra: { tenant },
      },
    });
  }, {
    resource: mcpResource(env),
    requiredScopes: [mcpScope],
    // Clients request exactly the scopes named here, so leaving one out would make its tools fail after sign-in.
    challengeScopes: mcpScopes,
  });
  return readableByBrowsers(await guarded(request));
}

export { CompanyUsage } from "./billing/usage";
export { EventSubscriptions } from "./subscriptions";
export { GenerateSalesReport } from "./report-workflow";
export { UserState } from "./user-state";

export default {
  async fetch(request: Request) {
    const bounded = await boundRequestBody(request);
    if (bounded instanceof Response) return bounded;
    const { pathname } = new URL(bounded.url);
    if (pathname === "/health") {
      if (bounded.method !== "GET" && bounded.method !== "HEAD") {
        return new Response("Method Not Allowed", { status: 405, headers: { allow: "GET, HEAD" } });
      }
      // Returns only status and version; touches no database, secrets, or tenant data.
      const headers = { "cache-control": "no-store" };
      return bounded.method === "HEAD"
        ? new Response(null, { status: 200, headers })
        : Response.json({ status: "ok", version: pkg.version }, { status: 200, headers });
    }
    if (pathname === "/stripe/webhook") return handleStripeWebhook(bounded, env);
    if (pathname.startsWith("/api/auth/") || pathname.startsWith("/.well-known/")) return createAuth(env).handler(bounded);
    if (pathname === "/mcp") return serveMcp(bounded, createAuth(env));
    const page = bounded.method === "GET" ? authPage(pathname) : null;
    return page ?? new Response("Not Found", { status: 404 });
  },
  async queue(batch: MessageBatch, workerEnv: Env) {
    if (isEventsQueue(batch.queue) || isEventsDlq(batch.queue)) {
      await handleEventQueue(batch, workerEnv);
      return;
    }
    await handleImportQueue(batch, workerEnv);
  },
  async scheduled(_controller: ScheduledController, workerEnv: Env) {
    await sweepUnsentEvents(workerEnv);
  },
} satisfies ExportedHandler<Env>;
