import { beforeAll, expect, it } from "vitest";
import { callTool, legacy, mcpRequest, modern, rpc } from "./mcp-http";
import { connect, fetchWorker } from "./oauth";
import type { Person } from "./oauth";

let ada: Person;
beforeAll(async () => { ada = await connect("Ada"); });

it("lists the same read-only tools on both protocol versions, none of which accepts SQL or an identity", async () => {
  for (const version of [modern, legacy]) {
    const { tools } = (await rpc(ada, "tools/list", {}, version)).result;
    expect(tools.map(({ name }: { name: string }) => name)).toEqual(["describe_schema", "answer_business_question", "compare_designs", "list_company_members"]);
    for (const tool of tools) {
      expect(tool).toMatchObject({ annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false }, inputSchema: { additionalProperties: false }, outputSchema: { type: "object" } });
      const inputs = Object.entries<{ enum?: string[] }>(tool.inputSchema.properties ?? {});
      expect(inputs.every(([name, schema]) => name === "question" && schema.enum)).toBe(true);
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

it("supports the legacy initialize sequence without a session", async () => {
  const start = await rpc(ada, "initialize", { protocolVersion: legacy, clientInfo: { name: "tests", version: "1.0.0" }, capabilities: {} }, legacy);
  expect(start.result).toMatchObject({ protocolVersion: legacy, serverInfo: { name: "learn-mcp-step-05" }, capabilities: { tools: {} } });
});

it("keeps 20 concurrent calls matched to their own requests on both protocol versions", async () => {
  const questions = ["top_products", "monthly_revenue", "best_customers", "quiet_customers"];
  const replies = await Promise.all(Array.from({ length: 20 }, (_, index) =>
    callTool(ada, "answer_business_question", { question: questions[index % 4] }, [modern, legacy][index % 2], index + 1)));
  expect(replies.map(({ structuredContent }) => structuredContent.question)).toEqual(replies.map((_, index) => questions[index % 4]));
});
