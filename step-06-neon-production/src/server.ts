import { McpServer } from "@modelcontextprotocol/server";
import { forTenant } from "./database";
import type { Identity } from "./identity";
import { registerCompanyTools } from "./tools/company";
import { registerOrderTools } from "./tools/orders";
import { registerReportTools } from "./tools/reports";
import type { ToolContext } from "./tools/shared";

export type ServerEnv = { AUTH_DB: D1Database; HYPERDRIVE: Pick<Hyperdrive, "connectionString"> };

export function createServer(env: ServerEnv, identity: Identity): McpServer {
  const server = new McpServer({ name: "learn-mcp-step-06", version: "1.0.0" }, { capabilities: { tools: { listChanged: false } } });
  const context: ToolContext = {
    identity,
    authDb: env.AUTH_DB,
    tenant: (work) => forTenant(env.HYPERDRIVE.connectionString, identity, work),
  };
  for (const register of [registerReportTools, registerOrderTools, registerCompanyTools]) register(server, context);
  return server;
}
