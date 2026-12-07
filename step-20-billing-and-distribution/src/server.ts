import { McpServer, requireScopes } from "@modelcontextprotocol/server";
import type { ScopeChallengeHandler } from "@modelcontextprotocol/server";
import pkg from "../package.json";
import { writeAudit } from "./audit";
import type { AuditResult } from "./audit";
import { scopes } from "./auth";
import type { ToolScope } from "./auth";
import { planLimitHint } from "./billing/plans";
import { companyUsageFor } from "./billing/usage";
import { registerEventMethods } from "./event-methods";
import { errorTypeOf, logToolCall, readErrorType, withSpan } from "./observability";
import { registerSkills, sharedSkillUri } from "./skills";
import { registerTasks } from "./tasks";
import { defaultFreePlan, inTenantDatabase } from "./tenant";
import type { Tenant } from "./tenant";
import { registerBillingTools } from "./tools/billing";
import { registerCompanyTools } from "./tools/company";
import { registerDashboardTools } from "./tools/dashboard";
import { registerDraftTools } from "./tools/draft";
import { registerEventTools } from "./tools/events";
import { registerImportTools } from "./tools/imports";
import { registerKnowledgeTools } from "./tools/knowledge";
import { registerOrderTools } from "./tools/orders";
import { registerReportRunTools } from "./tools/report-runs";
import { registerReportTools } from "./tools/reports";
import type { ToolContext } from "./tools/shared";
import { readRateLimit, userStateFor, writeRateLimit } from "./user-state";
import { registerWidgets, staticWidgetUris } from "./widgets";

// Admin tools require company:admin on the token in addition to the live database role check.
export const adminTools = new Set([
  "list_company_members",
  "list_audit_log",
  "invite_member",
  "remove_member",
  "update_company_settings",
  "update_company_playbook",
  "add_policy_document",
  "bulk_import_orders",
  "approve_report",
  "cancel_order",
  "upgrade_plan",
]);

// Billing status and upgrade tools remain callable even when a company has reached its monthly limit.
const alwaysAllowedTools = new Set(["get_my_plan", "upgrade_plan"]);

// Non-tool MCP methods that read or act on company business data and therefore require sales:read.
const readScopedMethods = new Set([
  "events/poll",
  "events/subscribe",
  "tasks/get",
  "tasks/update",
  "tasks/cancel",
  "skills/list",
]);

// Assigns every tool's required scope from its name and readOnlyHint. Fails closed if readOnlyHint is missing.
export function scopeForTool(name: string, annotations?: { readOnlyHint?: boolean }): ToolScope {
  if (typeof annotations?.readOnlyHint !== "boolean") {
    throw new Error(`Tool "${name}" must declare annotations.readOnlyHint so its scope is known.`);
  }
  if (adminTools.has(name)) return scopes.admin;
  return annotations.readOnlyHint ? scopes.read : scopes.write;
}

function classifyToolResult(result: unknown): AuditResult {
  if (result === null || typeof result !== "object" || !("isError" in result) || !result.isError) return "ok";
  const content = "content" in result && Array.isArray(result.content) ? result.content : [];
  const text = typeof content[0]?.text === "string" ? content[0].text : "";
  if (/^(403 Forbidden|Confirmation refused:|Action cancelled:)/.test(text)) return "refused";
  return "error";
}

function needsReadScope(method: string, params: Record<string, unknown> | undefined): boolean {
  if (readScopedMethods.has(method)) return true;
  if (method !== "skills/get" && method !== "resources/read") return false;
  const uri = typeof params?.uri === "string" ? params.uri : "";
  let canonical = uri;
  try { canonical = new URL(uri).href; } catch { /* Invalid URIs fail closed and require sales:read. */ }
  if (canonical === sharedSkillUri) return false;
  if (method === "resources/read" && staticWidgetUris.has(canonical)) return false;
  return true;
}

// Guards non-tool business data methods (events, tasks, company skills and resources) in one place,
// returning the same HTTP 403 insufficient_scope challenge on both modern and legacy HTTP transports.
function guardDataMethods(server: McpServer, env: Env, tenant: Tenant) {
  const baseResolve = server.resolveScopeChallenge;
  const checkRead = requireScopes(scopes.read);
  server.resolveScopeChallenge = async (context) => {
    const base = await baseResolve(context);
    if (base) return base;
    const params = context.request.params as Record<string, unknown> | undefined;
    if (!needsReadScope(context.request.method, params)) return undefined;
    const challenge = await checkRead(context);
    if (challenge) {
      await writeAudit(env, tenant, {
        actor: tenant.userId,
        tool: context.request.method,
        result: "refused",
        requestId: crypto.randomUUID(),
      });
    }
    return challenge;
  };
}

// Applies per-tool scopes, per-user read/write rate limits, audit logging and structured JSON logs
// in one place so a new tool cannot skip them.
function guardTools(server: McpServer, env: Env, tenant: Tenant) {
  const register = server.registerTool.bind(server);
  server.registerTool = ((
    name: string,
    config: { annotations?: { readOnlyHint?: boolean } },
    cb: (...args: unknown[]) => unknown,
  ) => {
    const scope = scopeForTool(name, config.annotations);
    const checkScope = requireScopes(scope);
    const isRead = config.annotations?.readOnlyHint === true;
    const recordOutcome = async (requestId: string, startedAt: number, result: AuditResult, errorType: string | null) => {
      logToolCall({
        tool: name,
        orgId: tenant.orgId,
        userId: tenant.userId,
        requestId,
        durationMs: Math.max(0, Date.now() - startedAt),
        result,
        errorType,
      });
      await writeAudit(env, tenant, { actor: tenant.userId, tool: name, result, requestId });
    };
    const scopeChallenge: ScopeChallengeHandler = async (ctx) => {
      const startedAt = Date.now();
      const challenge = await checkScope(ctx);
      if (challenge) {
        await recordOutcome(crypto.randomUUID(), startedAt, "refused", "InsufficientScope");
      }
      return challenge;
    };
    const guarded = { ...config, scopeChallenge };
    return register(name, guarded as never, (async (...args: unknown[]) => {
      const startedAt = Date.now();
      const requestId = crypto.randomUUID();
      try {
        const stub = userStateFor(env, tenant);
        const limit = isRead ? await stub.checkReadRateLimit() : await stub.checkWriteRateLimit();
        if (!limit.allowed) {
          await recordOutcome(requestId, startedAt, "refused", "RateLimitExceeded");
          const max = isRead ? readRateLimit : writeRateLimit;
          const kind = isRead ? "read" : "write";
          const unit = limit.retryAfterSeconds === 1 ? "second" : "seconds";
          return {
            isError: true,
            content: [{ type: "text", text: `Rate limit reached: at most ${max} ${kind} calls per minute. Try again in ${limit.retryAfterSeconds} ${unit}.` }],
          };
        }
      } catch (error) {
        // Fail closed if the Durable Object can't be reached.
        const errType = errorTypeOf(error);
        console.error("Rate limit check failed", { errorType: errType });
        await recordOutcome(requestId, startedAt, "error", errType);
        return { isError: true, content: [{ type: "text", text: "Could not check your rate limit right now. Try again shortly." }] };
      }
      if (!alwaysAllowedTools.has(name)) {
        const plan = tenant.plan ?? defaultFreePlan;
        try {
          const usage = await companyUsageFor(env, tenant).checkAndRecord(plan.monthlyLimit);
          if (!usage.allowed) {
            await recordOutcome(requestId, startedAt, "refused", "PlanLimitExceeded");
            const upgradeHint = planLimitHint(env);
            return {
              isError: true,
              content: [{
                type: "text",
                text: `Monthly plan limit reached: your company has used ${usage.used} of ${usage.limit} tool calls on the ${plan.name} plan for ${usage.month}. ${upgradeHint}`,
              }],
            };
          }
        } catch (error) {
          // Fail closed if the company usage Durable Object cannot be reached.
          const errType = errorTypeOf(error);
          console.error("Usage limit check failed", { errorType: errType });
          await recordOutcome(requestId, startedAt, "error", errType);
          return {
            isError: true,
            content: [{ type: "text", text: "Could not check your company's monthly usage right now. Try again shortly." }],
          };
        }
      }
      try {
        const result = await withSpan("mcp.tool", {
          "mcp.tool": name,
          "tenant.org_id": tenant.orgId,
          "request.id": requestId,
        }, async (span) => {
          const reply = await cb(...args);
          const outcome = classifyToolResult(reply);
          const errType = outcome === "ok" ? null : (readErrorType(reply) ?? (outcome === "refused" ? "Refused" : "ToolError"));
          span.setAttribute("mcp.result", outcome);
          if (errType) span.setAttribute("error.type", errType);
          return { reply, outcome, errType };
        });
        await recordOutcome(requestId, startedAt, result.outcome, result.errType);
        return result.reply;
      } catch (error) {
        await recordOutcome(requestId, startedAt, "error", errorTypeOf(error));
        throw error;
      }
    }) as never);
  }) as McpServer["registerTool"];
}

export function createServer(env: Env, tenant: Tenant): McpServer {
  // Register Tasks before tools so tools.listChanged stays false.
  const server = new McpServer({ name: "learn-mcp-step-20", version: pkg.version }, { capabilities: { resources: { listChanged: false } } });
  const context: ToolContext = { env, tenant, inTenant: (work) => inTenantDatabase(env, tenant, work) };
  registerTasks(server, context);
  registerEventMethods(server, context);
  guardTools(server, env, tenant);
  for (const register of [registerReportTools, registerDashboardTools, registerOrderTools, registerDraftTools, registerImportTools, registerReportRunTools, registerEventTools, registerKnowledgeTools, registerCompanyTools, registerBillingTools]) register(server, context);
  registerWidgets(server);
  registerSkills(server, context);
  guardDataMethods(server, env, tenant);
  return server;
}
