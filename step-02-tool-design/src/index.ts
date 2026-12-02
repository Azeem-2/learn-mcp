import { env } from "cloudflare:workers";
import { createMcpHandler } from "agents/mcp/server";
import { createServer } from "./server";

// The shared handler creates a fresh server. Only the KV binding stores note data.
// The factory isn't given the request's env, so it reads the binding from the `env` imported
// above. That import is the same bindings object Cloudflare passes to fetch() below.
const handleMcp = createMcpHandler(() => createServer(env.NOTES), { route: "/mcp" });

export default {
  // This `env` parameter shadows the import. The handler needs it in its call signature.
  fetch(request, env, ctx) {
    return handleMcp(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
