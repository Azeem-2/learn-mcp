import { McpServer } from "@modelcontextprotocol/server";
import { inTenantDatabase } from "./tenant";
import type { Tenant } from "./tenant";
import { registerCompanyTools } from "./tools/company";
import { registerKnowledgeTools } from "./tools/knowledge";
import { registerOrderTools } from "./tools/orders";
import { registerReportTools } from "./tools/reports";
import type { ToolContext } from "./tools/shared";

export function createServer(env: Env, tenant: Tenant): McpServer {
  const server = new McpServer({ name: "learn-mcp-step-08", version: "1.0.0" }, { capabilities: { tools: { listChanged: false } } });
  const context: ToolContext = { env, tenant, inTenant: (work) => inTenantDatabase(env, tenant, work) };
  for (const register of [registerReportTools, registerOrderTools, registerKnowledgeTools, registerCompanyTools]) register(server, context);
  return server;
}
