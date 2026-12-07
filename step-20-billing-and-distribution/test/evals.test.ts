import { beforeAll, describe, expect, it } from "vitest";
import rawDashboardPrompts from "../evals/dashboard.json";
import rawPrompts from "../evals/prompts.json";
import {
  checkExpectedSections,
  defaultEvalModel,
  evalPromptsFileSchema,
  formatResultsMarkdown,
  readEvalConfig,
  readOnlyToolConfigs,
  scoreChoiceResponse,
  scoreConnectorResponse,
  summarizeResults,
  toAnthropicTools,
} from "../evals/scoring";
import type { EvalPrompt, McpToolInfo } from "../evals/scoring";
import { rpc } from "./mcp-http";
import { connect } from "./oauth";
import type { Person } from "./oauth";

type ListedTool = McpToolInfo & { _meta?: { ui?: { resourceUri?: string } } };

let ada: Person;
beforeAll(async () => { ada = await connect("Ada"); });

describe("evals/prompts.json against the server", () => {
  it("names only real tools, real widgets, real argument keys, and 6 read-only connector prompts", async () => {
    const { prompts } = evalPromptsFileSchema.parse(rawPrompts);
    expect(prompts).toHaveLength(32);
    expect(prompts.map((p) => p.id)).toEqual(Array.from({ length: 32 }, (_, i) => String(i + 1).padStart(2, "0")));
    expect(new Set(prompts.map((p) => p.role))).toEqual(new Set(["manager", "staff"]));

    const { tools } = (await rpc(ada, "tools/list")).result as { tools: ListedTool[] };
    const { resources } = (await rpc(ada, "resources/list")).result as { resources: { uri: string }[] };
    const toolByName = new Map(tools.map((t) => [t.name, t]));
    const widgetUris = new Set(resources.map((r) => r.uri));

    const coveredWidgets = new Set<string>();
    for (const item of prompts) {
      for (const name of item.expectedTools) {
        const tool = toolByName.get(name);
        expect(tool, `prompt ${item.id} references unknown tool ${name}`).toBeDefined();
        const props = (tool!.inputSchema.properties ?? {}) as Record<string, unknown>;
        for (const argKey of [...Object.keys(item.expectedArgs), ...item.requiredArgs]) {
          expect(props, `prompt ${item.id} arg "${argKey}" on ${name}`).toHaveProperty(argKey);
        }
      }
      if (item.expectedWidget !== null) {
        expect(widgetUris.has(item.expectedWidget), `prompt ${item.id} widget ${item.expectedWidget}`).toBe(true);
        expect(
          item.expectedTools.some((name) => toolByName.get(name)?._meta?.ui?.resourceUri === item.expectedWidget),
          `prompt ${item.id} widget matches an expected tool`,
        ).toBe(true);
        coveredWidgets.add(item.expectedWidget);
      } else {
        for (const name of item.expectedTools) {
          expect(toolByName.get(name)?._meta?.ui?.resourceUri, `prompt ${item.id} unexpected widget on ${name}`).toBeUndefined();
        }
      }
    }
    expect(coveredWidgets).toEqual(new Set([
      "ui://stockroom/order-form.html",
      "ui://stockroom/orders-table.html",
      "ui://stockroom/plan-status.html",
      "ui://stockroom/sales-chart.html",
      "ui://stockroom/task-status.html",
    ]));

    // Validate evals/dashboard.json (21 prompts) against the live server and verify all 6 widgets are covered.
    const { prompts: dashboardPrompts } = evalPromptsFileSchema.parse(rawDashboardPrompts);
    expect(dashboardPrompts).toHaveLength(21);
    expect(dashboardPrompts.map((p) => p.id)).toEqual(Array.from({ length: 21 }, (_, i) => String(i + 1).padStart(2, "0")));
    const dashboardWidgets = new Set<string>();
    for (const item of dashboardPrompts) {
      for (const name of item.expectedTools) {
        const tool = toolByName.get(name);
        expect(tool, `dashboard prompt ${item.id} references unknown tool ${name}`).toBeDefined();
        const props = (tool!.inputSchema.properties ?? {}) as Record<string, unknown>;
        for (const argKey of [...Object.keys(item.expectedArgs), ...item.requiredArgs]) {
          expect(props, `dashboard prompt ${item.id} arg "${argKey}" on ${name}`).toHaveProperty(argKey);
        }
      }
      if (item.expectedTools.includes("show_dashboard")) {
        expect(item.expectedSections?.length, `dashboard prompt ${item.id} expectedSections`).toBeGreaterThan(0);
      }
      if (item.expectedWidget !== null) {
        expect(widgetUris.has(item.expectedWidget), `dashboard prompt ${item.id} widget`).toBe(true);
        expect(
          item.expectedTools.some((name) => toolByName.get(name)?._meta?.ui?.resourceUri === item.expectedWidget),
          `dashboard prompt ${item.id} widget matches tool`,
        ).toBe(true);
        dashboardWidgets.add(item.expectedWidget);
      }
    }
    expect(new Set([...coveredWidgets, ...dashboardWidgets])).toEqual(widgetUris);
    expect(dashboardWidgets).toEqual(widgetUris);
    for (const item of dashboardPrompts.filter((p) => p.connector)) {
      for (const name of item.expectedTools) {
        expect(toolByName.get(name)?.annotations?.readOnlyHint, `dashboard connector ${item.id} ${name}`).toBe(true);
      }
    }

    const connectorPrompts = prompts.filter((p) => p.connector);
    expect(connectorPrompts).toHaveLength(6);
    for (const item of connectorPrompts) {
      for (const name of item.expectedTools) {
        expect(toolByName.get(name)?.annotations?.readOnlyHint, `connector prompt ${item.id} tool ${name}`).toBe(true);
      }
    }

    const anthropicTools = toAnthropicTools(tools);
    expect(anthropicTools).toHaveLength(tools.length);
    for (let i = 0; i < anthropicTools.length - 1; i++) {
      expect("cache_control" in anthropicTools[i]).toBe(false);
    }
    expect(anthropicTools.at(-1)).toMatchObject({ cache_control: { type: "ephemeral" } });

    const readOnly = readOnlyToolConfigs(tools);
    const expectedReadOnly = tools.filter((t) => t.annotations?.readOnlyHint === true).map((t) => t.name).sort();
    expect(Object.keys(readOnly).sort()).toEqual(expectedReadOnly);
    expect(readOnly.create_order).toBeUndefined();
    expect(readOnly.cancel_order).toBeUndefined();
  });
});

describe("eval scoring helpers", () => {
  const samplePrompt: EvalPrompt = {
    id: "01",
    role: "manager",
    connector: true,
    prompt: "Show a revenue chart by month from 2026-01-01 to 2026-06-30.",
    expectedTools: ["get_sales_summary"],
    expectedArgs: { groupBy: "month", from: "2026-01-01", to: "2026-06-30" },
    requiredArgs: [],
    expectedWidget: "ui://stockroom/sales-chart.html",
  };
  const freeTextPrompt: EvalPrompt = {
    id: "10",
    role: "staff",
    connector: true,
    prompt: "A customer wants something for a spicy curry.",
    expectedTools: ["find_products"],
    expectedArgs: {},
    requiredArgs: ["need"],
    expectedWidget: null,
  };

  it("validates settings and never includes secret values in errors", () => {
    const missing = readEvalConfig({ ANTHROPIC_API_KEY: "sk-secret-value" });
    expect(missing).toEqual({ ok: false, missing: ["STAGING_MCP_URL", "STAGING_TOKEN"] });
    expect(JSON.stringify(missing)).not.toContain("sk-secret-value");

    const badUrl = readEvalConfig({ ANTHROPIC_API_KEY: "k", STAGING_MCP_URL: "ftp://example.com/mcp", STAGING_TOKEN: "t" });
    expect(badUrl.ok).toBe(false);

    const defaults = readEvalConfig({ ANTHROPIC_API_KEY: "k", STAGING_MCP_URL: "https://example.com/mcp", STAGING_TOKEN: "t" });
    expect(defaults).toEqual({
      ok: true,
      config: { anthropicApiKey: "k", stagingMcpUrl: "https://example.com/mcp", stagingToken: "t", model: defaultEvalModel },
    });

    const override = readEvalConfig({ ANTHROPIC_API_KEY: "k", STAGING_MCP_URL: "https://example.com/mcp", STAGING_TOKEN: "t", EVAL_MODEL: "claude-sonnet-5-5" });
    expect(override.ok && override.config.model).toBe("claude-sonnet-5-5");

    // --via=claude-code runs on a Claude plan's login, so only then may the API key be missing.
    const noKey = readEvalConfig({ STAGING_MCP_URL: "https://example.com/mcp", STAGING_TOKEN: "t" }, { apiKeyRequired: false });
    expect(noKey.ok && noKey.config.anthropicApiKey).toBeNull();
    expect(readEvalConfig({ STAGING_MCP_URL: "https://example.com/mcp", STAGING_TOKEN: "t" })).toEqual({ ok: false, missing: ["ANTHROPIC_API_KEY"] });
  });

  it("scores Part 1 choice responses including args, stop_reason failures, and first-tool-only rule", () => {
    const ok = scoreChoiceResponse(samplePrompt, {
      stop_reason: "tool_use",
      content: [
        { type: "text", name: undefined },
        { type: "tool_use", name: "get_sales_summary", input: { groupBy: "MONTH", from: "2026-01-01", to: "2026-06-30" } },
        { type: "tool_use", name: "list_orders", input: {} },
      ],
      usage: { input_tokens: 500, output_tokens: 40, cache_creation_input_tokens: 400, cache_read_input_tokens: 0 },
    });
    expect(ok).toMatchObject({ passed: true, actualTool: "get_sales_summary", reason: "ok" });

    const wrongTool = scoreChoiceResponse(samplePrompt, {
      stop_reason: "tool_use",
      content: [{ type: "tool_use", name: "answer_business_question", input: { question: "monthly_revenue" } }],
    });
    expect(wrongTool).toMatchObject({ passed: false, actualTool: "answer_business_question" });
    expect(wrongTool.reason).toContain("chose answer_business_question");

    const wrongToolSameArguments = scoreChoiceResponse(samplePrompt, {
      stop_reason: "tool_use",
      content: [{ type: "tool_use", name: "list_orders", input: { groupBy: "month", from: "2026-01-01", to: "2026-06-30" } }],
    });
    expect(wrongToolSameArguments.passed).toBe(false);

    const badArg = scoreChoiceResponse(samplePrompt, {
      stop_reason: "tool_use",
      content: [{ type: "tool_use", name: "get_sales_summary", input: { groupBy: "product", from: "2026-01-01", to: "2026-06-30" } }],
    });
    expect(badArg.passed).toBe(false);
    expect(badArg.reason).toContain("groupBy");

    const emptyRequired = scoreChoiceResponse(freeTextPrompt, {
      stop_reason: "tool_use",
      content: [{ type: "tool_use", name: "find_products", input: { need: "   " } }],
    });
    expect(emptyRequired.passed).toBe(false);
    expect(emptyRequired.reason).toContain("need");

    for (const stop of ["refusal", "max_tokens"] as const) {
      const stopped = scoreChoiceResponse(samplePrompt, { stop_reason: stop, content: [] });
      expect(stopped).toMatchObject({ passed: false, actualTool: null, reason: `stop_reason: ${stop}` });
    }

    // expectedSections matches regardless of section order and checks groupBy / year.
    const dashPrompt: EvalPrompt = {
      id: "01",
      role: "manager",
      connector: true,
      prompt: "Show Q2 KPIs and monthly chart.",
      expectedTools: ["show_dashboard"],
      expectedArgs: { from: "2026-04-01", to: "2026-06-30" },
      requiredArgs: ["title"],
      expectedSections: [{ kind: "kpis" }, { kind: "chart", groupBy: "month" }],
      expectedWidget: "ui://stockroom/dashboard.html",
    };
    expect(checkExpectedSections({ sections: [{ kind: "chart", groupBy: "month" }, { kind: "kpis", metrics: ["revenue"] }] }, dashPrompt.expectedSections)).toBeNull();
    expect(checkExpectedSections({ sections: [{ kind: "chart", groupBy: "product" }, { kind: "kpis", metrics: ["revenue"] }] }, dashPrompt.expectedSections)).toContain("missing expected section");
    const dashPass = scoreChoiceResponse(dashPrompt, {
      stop_reason: "tool_use",
      content: [{
        type: "tool_use",
        name: "show_dashboard",
        input: {
          title: "Q2 Review",
          from: "2026-04-01",
          to: "2026-06-30",
          sections: [{ kind: "chart", groupBy: "month" }, { kind: "kpis", metrics: ["revenue"] }],
        },
      }],
    });
    expect(dashPass.passed).toBe(true);
  });

  it("scores Part 2 MCP connector responses and flags is_error or missing results", () => {
    const ok = scoreConnectorResponse(freeTextPrompt, {
      stop_reason: "end_turn",
      content: [
        { type: "mcp_tool_use", id: "tu_1", name: "find_products", input: { need: "spicy curry" } },
        { type: "mcp_tool_result", tool_use_id: "tu_1", is_error: false },
      ],
      usage: { input_tokens: 300, output_tokens: 60 },
    });
    expect(ok).toMatchObject({ passed: true, actualTool: "find_products", toolError: false, reason: "ok" });

    const errored = scoreConnectorResponse(freeTextPrompt, {
      stop_reason: "end_turn",
      content: [
        { type: "mcp_tool_use", id: "tu_2", name: "find_products", input: { need: "spicy curry" } },
        { type: "mcp_tool_result", tool_use_id: "tu_2", is_error: true },
      ],
    });
    expect(errored).toMatchObject({ passed: false, toolError: true });

    const missingResult = scoreConnectorResponse(freeTextPrompt, {
      stop_reason: "end_turn",
      content: [{ type: "mcp_tool_use", id: "tu_3", name: "find_products", input: { need: "spicy curry" } }],
    });
    expect(missingResult.passed).toBe(false);
    expect(missingResult.reason).toContain("missing mcp_tool_result");

    const wrongTool = scoreConnectorResponse(freeTextPrompt, {
      stop_reason: "end_turn",
      content: [
        { type: "mcp_tool_use", id: "tu_4", name: "list_catalog", input: { need: "spicy curry" } },
        { type: "mcp_tool_result", tool_use_id: "tu_4", is_error: false },
      ],
    });
    expect(wrongTool.passed).toBe(false);

    const refused = scoreConnectorResponse(freeTextPrompt, { stop_reason: "refusal", content: [] });
    expect(refused).toMatchObject({ passed: false, reason: "stop_reason: refusal" });
  });

  it("summarizes pass threshold, tokens, confused pairs, and formats results markdown", () => {
    const passRow = scoreChoiceResponse(samplePrompt, {
      stop_reason: "tool_use",
      content: [{ type: "tool_use", name: "get_sales_summary", input: { groupBy: "month", from: "2026-01-01", to: "2026-06-30" } }],
      usage: { input_tokens: 100, output_tokens: 20, cache_creation_input_tokens: 50, cache_read_input_tokens: 10 },
    });
    const missRow = scoreChoiceResponse(samplePrompt, {
      stop_reason: "tool_use",
      content: [{ type: "tool_use", name: "answer_business_question", input: { question: "monthly_revenue" } }],
      usage: { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 50 },
    });
    const connOk = scoreConnectorResponse(freeTextPrompt, {
      stop_reason: "end_turn",
      content: [
        { type: "mcp_tool_use", id: "tu_1", name: "find_products", input: { need: "spicy curry" } },
        { type: "mcp_tool_result", tool_use_id: "tu_1", is_error: false },
      ],
      usage: { input_tokens: 200, output_tokens: 30 },
    });

    const atNinety = summarizeResults([...Array.from({ length: 8 }, () => passRow), missRow], [connOk]);
    expect(atNinety.meetsThreshold).toBe(true);
    expect(atNinety.passRate).toBeCloseTo(0.9);
    expect(atNinety.confusedPairs).toEqual([{ expected: "get_sales_summary", actual: "answer_business_question", count: 1, promptIds: ["01"] }]);

    const belowNinety = summarizeResults([passRow, missRow], [connOk]);
    expect(belowNinety.meetsThreshold).toBe(false);
    expect(belowNinety.tokens).toEqual({ input: 400, output: 70, cacheCreation: 50, cacheRead: 60 });

    const md = formatResultsMarkdown({ date: "2026-12-03", model: "claude-opus-5-5", choiceResults: [passRow, missRow], connectorResults: [connOk] });
    expect(md).toContain("2026-12-03");
    expect(md).toContain("`claude-opus-5-5`");
    expect(md).toContain("2/3 (66.7%)");
    expect(md).toContain("`get_sales_summary` -> `answer_business_question` (1x: prompts 01)");
    expect(md).toContain("input 400, output 70, cache write 50, cache read 60");
  });
});
