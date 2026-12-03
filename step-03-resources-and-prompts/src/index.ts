import { env } from "cloudflare:workers";
import { createMcpHandler } from "agents/mcp/server";
import type { StatelessMcpHandler } from "agents/mcp/server";
import { createServer } from "./server";

// The shared handler creates a fresh server. Only the KV binding stores note data.
// The factory isn't given the request's env, so it reads the binding from the `env` imported
// above. That import is the same bindings object Cloudflare passes to fetch() below.
// The handler's local event bus connects mutations to open subscription streams.
const handleMcp: StatelessMcpHandler = createMcpHandler(
  () => createServer(env.NOTES, () => handleMcp.notify.resourcesChanged()),
  { route: "/mcp" },
);

export default {
  // This `env` parameter shadows the import. The handler needs it in its call signature.
  fetch(request: Request, env, ctx) {
    return handleMcp(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
