import { McpServer } from "@modelcontextprotocol/server";
import { registerEventMethods } from "./event-methods";
import { registerSkills } from "./skills";
import { registerTasks } from "./tasks";
import { inTenantDatabase } from "./tenant";
import type { Tenant } from "./tenant";
import { registerCompanyTools } from "./tools/company";
import { registerDraftTools } from "./tools/draft";
import { registerEventTools } from "./tools/events";
import { registerImportTools } from "./tools/imports";
import { registerKnowledgeTools } from "./tools/knowledge";
import { registerOrderTools } from "./tools/orders";
import { registerReportRunTools } from "./tools/report-runs";
import { registerReportTools } from "./tools/reports";
import type { ToolContext } from "./tools/shared";
import { userStateFor, writeRateLimit } from "./user-state";
import { registerWidgets } from "./widgets";

// Applies the per-user write rate limit in one place to every tool with readOnlyHint === false.
function limitWriteTools(server: McpServer, env: Env, tenant: Tenant) {
  const register = server.registerTool.bind(server);
  server.registerTool = ((
    name: string,
    config: { annotations?: { readOnlyHint?: boolean } },
    cb: (...args: unknown[]) => unknown,
  ) => {
    if (config.annotations?.readOnlyHint !== false) {
      return register(name, config as never, cb as never);
    }
    return register(name, config as never, (async (...args: unknown[]) => {
      try {
        const limit = await userStateFor(env, tenant).checkWriteRateLimit();
        if (!limit.allowed) {
          const unit = limit.retryAfterSeconds === 1 ? "second" : "seconds";
          return {
            isError: true,
            content: [{ type: "text", text: `Rate limit reached: at most ${writeRateLimit} write calls per minute. Try again in ${limit.retryAfterSeconds} ${unit}.` }],
          };
        }
      } catch (error) {
        // Fail closed if the Durable Object can't be reached.
        console.error("Rate limit check failed", { errorType: error instanceof Error ? error.name : typeof error });
        return { isError: true, content: [{ type: "text", text: "Could not check your rate limit right now. Try again shortly." }] };
      }
      return cb(...args);
    }) as never);
  }) as McpServer["registerTool"];
}

export function createServer(env: Env, tenant: Tenant): McpServer {
  // Register Tasks before tools so tools.listChanged stays false.
  const server = new McpServer({ name: "learn-mcp-step-15", version: "1.0.0" }, { capabilities: { resources: { listChanged: false } } });
  const context: ToolContext = { env, tenant, inTenant: (work) => inTenantDatabase(env, tenant, work) };
  registerTasks(server, context);
  registerEventMethods(server, context);
  limitWriteTools(server, env, tenant);
  for (const register of [registerReportTools, registerOrderTools, registerDraftTools, registerImportTools, registerReportRunTools, registerEventTools, registerKnowledgeTools, registerCompanyTools]) register(server, context);
  registerWidgets(server);
  registerSkills(server, context);
  return server;
}
