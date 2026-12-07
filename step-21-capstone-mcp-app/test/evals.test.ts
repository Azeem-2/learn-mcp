import { beforeAll, describe, expect, it } from "vitest";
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

describe("evals/prompts.json against the Stockroom Inventory server", () => {
  it("contains 28 staff and manager prompts naming real tools, all 4 widgets, valid argument keys, and read-only connector prompts", async () => {
    const { prompts } = evalPromptsFileSchema.parse(rawPrompts);
    expect(prompts).toHaveLength(28);
    expect(prompts.map((p) => p.id)).toEqual(Array.from({ length: 28 }, (_, i) => String(i + 1).padStart(2, "0")));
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
      if (item.expectedTools.includes("show_inventory_dashboard")) {
        expect(item.expectedSections?.length, `prompt ${item.id} expectedSections`).toBeGreaterThan(0);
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
    expect(coveredWidgets).toEqual(widgetUris);

    const connectorPrompts = prompts.filter((p) => p.connector);
    expect(connectorPrompts.length).toBeGreaterThanOrEqual(5);
    for (const item of connectorPrompts) {
      for (const name of item.expectedTools) {
        expect(toolByName.get(name)?.annotations?.readOnlyHint, `connector prompt ${item.id} tool ${name}`).toBe(true);
      }
    }

    const anthropicTools = toAnthropicTools(tools);
    expect(anthropicTools).toHaveLength(tools.length);
    expect(anthropicTools.at(-1)).toMatchObject({ cache_control: { type: "ephemeral" } });

    const readOnly = readOnlyToolConfigs(tools);
    expect(readOnly.record_stock_movement).toBeUndefined();
    expect(readOnly.cancel_purchase_order).toBeUndefined();
    expect(readOnly.list_stock).toEqual({ enabled: true });
  });
});

describe("eval scoring helpers", () => {
  const samplePrompt: EvalPrompt = {
    id: "01",
    role: "staff",
    connector: true,
    prompt: "Show all low-stock items.",
    expectedTools: ["list_stock"],
    expectedArgs: { lowStockOnly: true },
    requiredArgs: [],
    expectedWidget: "ui://stockroom/stock-table.html",
  };
  const dashPrompt: EvalPrompt = {
    id: "19",
    role: "manager",
    connector: true,
    prompt: "Show inventory KPIs and low-stock table.",
    expectedTools: ["show_inventory_dashboard"],
    expectedArgs: {},
    requiredArgs: ["title"],
    expectedSections: [{ kind: "kpis" }, { kind: "stock_table", lowStockOnly: true }],
    expectedWidget: "ui://stockroom/inventory-dashboard.html",
  };

  it("validates settings without leaking secrets", () => {
    const missing = readEvalConfig({ ANTHROPIC_API_KEY: "sk-secret-value" });
    expect(missing).toEqual({ ok: false, missing: ["STAGING_MCP_URL", "STAGING_TOKEN"] });
    expect(JSON.stringify(missing)).not.toContain("sk-secret-value");
    expect(readEvalConfig({ ANTHROPIC_API_KEY: "k", STAGING_MCP_URL: "https://example.com/mcp", STAGING_TOKEN: "t" }))
      .toEqual({ ok: true, config: { anthropicApiKey: "k", stagingMcpUrl: "https://example.com/mcp", stagingToken: "t", model: defaultEvalModel } });

    // --via=claude-code runs on a Claude plan's login, so only then may the API key be missing.
    const noKey = readEvalConfig({ STAGING_MCP_URL: "https://example.com/mcp", STAGING_TOKEN: "t" }, { apiKeyRequired: false });
    expect(noKey.ok && noKey.config.anthropicApiKey).toBeNull();
    expect(readEvalConfig({ STAGING_MCP_URL: "https://example.com/mcp", STAGING_TOKEN: "t" })).toEqual({ ok: false, missing: ["ANTHROPIC_API_KEY"] });
  });

  it("scores choice, dashboard sections, connector responses and summarizes results", () => {
    const ok = scoreChoiceResponse(samplePrompt, {
      stop_reason: "tool_use",
      content: [{ type: "tool_use", name: "list_stock", input: { lowStockOnly: true } }],
      usage: { input_tokens: 200, output_tokens: 25 },
    });
    expect(ok).toMatchObject({ passed: true, actualTool: "list_stock", reason: "ok" });

    expect(checkExpectedSections({ sections: [{ kind: "stock_table", lowStockOnly: true }, { kind: "kpis", metrics: ["total_skus"] }] }, dashPrompt.expectedSections)).toBeNull();
    expect(checkExpectedSections({ sections: [{ kind: "stock_table", lowStockOnly: false }] }, dashPrompt.expectedSections)).toContain("missing expected section");

    const connOk = scoreConnectorResponse(samplePrompt, {
      stop_reason: "end_turn",
      content: [
        { type: "mcp_tool_use", id: "tu_1", name: "list_stock", input: { lowStockOnly: true } },
        { type: "mcp_tool_result", tool_use_id: "tu_1", is_error: false },
      ],
    });
    expect(connOk).toMatchObject({ passed: true, actualTool: "list_stock", toolError: false });

    const summary = summarizeResults([ok], [connOk]);
    expect(summary.meetsThreshold).toBe(true);
    const md = formatResultsMarkdown({ date: "2026-12-03", model: "claude-opus-5-5", choiceResults: [ok], connectorResults: [connOk] });
    expect(md).toContain("Stockroom Inventory");
    expect(md).toContain("2/2 (100.0%)");
  });
});
