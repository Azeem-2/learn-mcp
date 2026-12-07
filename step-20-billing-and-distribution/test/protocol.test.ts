import { beforeAll, expect, it } from "vitest";
import { callTool, legacy, mcpRequest, modern, rpc } from "./mcp-http";
import { connect, fetchWorker } from "./oauth";
import type { Person } from "./oauth";

let ada: Person;
beforeAll(async () => { ada = await connect("Ada"); });

it("lists the same tools on both protocol versions, and none accepts SQL, a company or a user", async () => {
  for (const version of [modern, legacy]) {
    const { tools } = (await rpc(ada, "tools/list", {}, version)).result;
    expect(tools.map(({ name }: { name: string }) => name)).toEqual(["describe_schema", "get_sales_summary", "answer_business_question", "compare_designs", "show_dashboard",
      "list_orders", "get_order", "list_catalog", "open_order_form", "create_order", "cancel_order", "add_to_draft", "view_draft", "clear_draft", "submit_draft", "bulk_import_orders", "get_import_status", "start_sales_report", "generate_sales_report", "get_report_status", "confirm_sales_report", "approve_report", "list_recent_events", "search_sales_policy", "find_products", "add_policy_document", "list_my_companies", "list_company_members", "invite_member", "remove_member", "get_company_settings", "update_company_settings", "update_company_playbook", "list_audit_log", "get_my_plan", "upgrade_plan"]);
    for (const { name, annotations, inputSchema, outputSchema } of tools) {
      expect({ name, writes: !annotations.readOnlyHint }).toEqual({ name, writes: /^(create|cancel|add|update|invite|remove|clear|submit|bulk|start|generate|confirm|approve|upgrade)_/.test(name) });
      expect(outputSchema.type).toBe("object");
      // Every tool refuses arguments it doesn't list, so a company or user can't be slipped in.
      expect(inputSchema.additionalProperties, name).toBe(false);
      expect(JSON.stringify(inputSchema), name).not.toMatch(/"(org|user|tenant|company|sql|html)\w*":/i);
    }
  }
});

it("refuses an unknown host, an untrusted origin and an unknown path", async () => {
  expect((await fetchWorker(new Request("http://localhost/other"))).status).toBe(404);
  for (const [name, value] of [["host", "untrusted.example"], ["origin", "https://untrusted.example"]]) {
    const request = mcpRequest(ada, "tools/list");
    request.headers.set(name, value);
    expect((await fetchWorker(request)).status).toBe(403);
  }
});

it("declares the Tasks, Skills and Events extensions in server/discover without legacy task capabilities or prompts", async () => {
  const discover = await rpc(ada, "server/discover", {}, modern);
  expect(discover.result.capabilities.extensions).toMatchObject({
    "io.modelcontextprotocol/tasks": {},
    "io.modelcontextprotocol/skills": {},
    "io.modelcontextprotocol/events": {},
  });
  expect(discover.result.capabilities.tasks).toBeUndefined();
  expect(discover.result.capabilities.prompts).toBeUndefined();
  expect((await rpc(ada, "prompts/list", {}, modern, 1, {}, 404)).error?.code).toBe(-32601);
});

it("supports the legacy initialize sequence without a session and advertises Events", async () => {
  const start = await rpc(ada, "initialize", { protocolVersion: legacy, clientInfo: { name: "tests", version: "1.0.0" }, capabilities: {} }, legacy);
  expect(start.result).toMatchObject({
    protocolVersion: legacy,
    serverInfo: { name: "learn-mcp-step-20" },
    capabilities: { tools: {}, extensions: { "io.modelcontextprotocol/events": {} } },
  });
});

it("keeps 20 concurrent calls matched to their own requests on both protocol versions", async () => {
  const questions = ["top_products", "monthly_revenue", "best_customers", "quiet_customers"];
  const replies = await Promise.all(Array.from({ length: 20 }, (_, index) =>
    callTool(ada, "answer_business_question", { question: questions[index % 4] }, [modern, legacy][index % 2], index + 1)));
  expect(replies.map(({ structuredContent }) => structuredContent.question)).toEqual(replies.map((_, index) => questions[index % 4]));
});
