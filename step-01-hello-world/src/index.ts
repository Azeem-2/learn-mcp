import { createMcpHandler } from "agents/mcp/server";
import { createServer } from "./server";

// The handler is shared. Its factory creates a separate server for each request.
const handleMcp = createMcpHandler(createServer, { route: "/mcp" });

export default {
  fetch(request, env, ctx) {
    return handleMcp(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
