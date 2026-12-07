// Pure scoring, config parsing, tool mapping, and report formatting for Stockroom Inventory evals.
import { z } from "zod";

export const defaultEvalModel = "claude-opus-5-5";
export const passThreshold = 0.9;

export const expectedSectionSchema = z.strictObject({
  kind: z.enum(["kpis", "category_chart", "stock_table", "po_table"]),
  lowStockOnly: z.boolean().optional(),
  status: z.enum(["submitted", "approved", "received", "cancelled"]).optional(),
});
export type ExpectedSection = z.infer<typeof expectedSectionSchema>;

export const evalPromptSchema = z.strictObject({
  id: z.string().regex(/^\d{2}$/),
  role: z.enum(["manager", "staff"]),
  connector: z.boolean(),
  prompt: z.string().min(5),
  expectedTools: z.array(z.string().min(1)).min(1),
  expectedArgs: z.record(z.string(), z.unknown()),
  requiredArgs: z.array(z.string().min(1)),
  expectedSections: z.array(expectedSectionSchema).min(1).max(4).optional(),
  expectedWidget: z.string().startsWith("ui://").nullable(),
});
export type EvalPrompt = z.infer<typeof evalPromptSchema>;
export const evalPromptsFileSchema = z.strictObject({ prompts: z.array(evalPromptSchema).min(1) });

export const evalBaselineSchema = z.strictObject({
  passRate: z.number().min(0).max(1),
  model: z.string().min(1),
  recordedAt: z.iso.date(),
  notes: z.string().min(1).optional(),
});
export type EvalBaseline = z.infer<typeof evalBaselineSchema>;

export const requiredPassRate = (baseline: EvalBaseline): number => Math.max(passThreshold, baseline.passRate);
export const meetsBaseline = (passRate: number, baseline: EvalBaseline): boolean => passRate >= requiredPassRate(baseline);

// anthropicApiKey is null for --via=claude-code, which runs on a Claude plan's login instead.
export type EvalConfig = { anthropicApiKey: string | null; stagingMcpUrl: string; stagingToken: string; model: string };
export type EvalConfigResult = { ok: true; config: EvalConfig } | { ok: false; missing: string[]; invalid?: string };
export type McpToolInfo = {
  name: string;
  description?: string;
  inputSchema: Record<string, unknown>;
  annotations?: { readOnlyHint?: boolean };
};
export type UsageTotals = { input: number; output: number; cacheCreation: number; cacheRead: number };
export type UsageLike = {
  input_tokens?: number | null;
  output_tokens?: number | null;
  cache_creation_input_tokens?: number | null;
  cache_read_input_tokens?: number | null;
};
export type ChoiceResponseLike = {
  stop_reason: string | null;
  content: ReadonlyArray<{ type: string; name?: string; input?: unknown }>;
  usage?: UsageLike;
};
export type ConnectorResponseLike = {
  stop_reason: string | null;
  content: ReadonlyArray<{ type: string; id?: string; name?: string; input?: unknown; tool_use_id?: string; is_error?: boolean }>;
  usage?: UsageLike;
};
export type ChoiceScore = {
  id: string;
  role: "manager" | "staff";
  prompt: string;
  expectedTools: string[];
  expectedWidget: string | null;
  actualTool: string | null;
  passed: boolean;
  reason: string;
  usage: UsageTotals;
};
export type ConnectorScore = {
  id: string;
  prompt: string;
  expectedTools: string[];
  actualTool: string | null;
  toolError: boolean;
  passed: boolean;
  reason: string;
  usage: UsageTotals;
};
export type ConfusedPair = { expected: string; actual: string; count: number; promptIds: string[] };

const requiredKeys = ["ANTHROPIC_API_KEY", "STAGING_MCP_URL", "STAGING_TOKEN"] as const;

export function readEvalConfig(env: Record<string, string | undefined>, options: { apiKeyRequired?: boolean } = {}): EvalConfigResult {
  const apiKeyRequired = options.apiKeyRequired ?? true;
  const missing = requiredKeys.filter((key) => (apiKeyRequired || key !== "ANTHROPIC_API_KEY") && !env[key]?.trim());
  if (missing.length) return { ok: false, missing: [...missing] };
  const stagingMcpUrl = env.STAGING_MCP_URL!.trim();
  try {
    const parsed = new URL(stagingMcpUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return { ok: false, missing: [], invalid: "STAGING_MCP_URL must use http or https." };
    }
  } catch {
    return { ok: false, missing: [], invalid: "STAGING_MCP_URL is not a valid URL." };
  }
  return {
    ok: true,
    config: {
      anthropicApiKey: apiKeyRequired ? env.ANTHROPIC_API_KEY!.trim() : null,
      stagingMcpUrl,
      stagingToken: env.STAGING_TOKEN!.trim(),
      model: env.EVAL_MODEL?.trim() || defaultEvalModel,
    },
  };
}

// Converts MCP tools/list entries into Anthropic tool definitions, caching the static list on the last entry.
export function toAnthropicTools(mcpTools: readonly McpToolInfo[]) {
  if (!mcpTools.length) throw new Error("Staging server returned no tools.");
  return mcpTools.map((tool, index) => ({
    name: tool.name,
    description: tool.description ?? "",
    input_schema: { type: "object" as const, ...tool.inputSchema },
    ...(index === mcpTools.length - 1 ? { cache_control: { type: "ephemeral" as const } } : {}),
  }));
}

// Part 2 runs real tool calls against staging, so only tools explicitly marked readOnlyHint: true are enabled.
export function readOnlyToolConfigs(mcpTools: readonly McpToolInfo[]): Record<string, { enabled: true }> {
  const entries = mcpTools
    .filter((tool) => tool.annotations?.readOnlyHint === true)
    .map((tool) => [tool.name, { enabled: true as const }] as const);
  return Object.fromEntries(entries);
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function deepMatches(actual: unknown, expected: unknown): boolean {
  if (typeof expected === "string") return typeof actual === "string" && actual.trim().toLowerCase() === expected.trim().toLowerCase();
  if (Array.isArray(expected)) return Array.isArray(actual) && actual.length === expected.length && expected.every((item, i) => deepMatches(actual[i], item));
  if (isRecord(expected)) return isRecord(actual) && Object.entries(expected).every(([k, v]) => deepMatches(actual[k], v));
  return actual === expected;
}

export function checkArguments(actual: unknown, expected: Record<string, unknown>, required: string[]): string | null {
  const entries = Object.entries(expected);
  if (!entries.length && !required.length) return null;
  if (!isRecord(actual)) return "tool arguments were not an object";
  for (const [key, value] of entries) {
    if (!deepMatches(actual[key], value)) return `argument "${key}" did not match expected ${JSON.stringify(value)}`;
  }
  for (const key of required) {
    const val = actual[key];
    if (val === undefined || val === null || (typeof val === "string" && !val.trim())) {
      return `missing non-empty argument "${key}"`;
    }
  }
  return null;
}

const readUsage = (usage?: UsageLike): UsageTotals => ({
  input: usage?.input_tokens ?? 0,
  output: usage?.output_tokens ?? 0,
  cacheCreation: usage?.cache_creation_input_tokens ?? 0,
  cacheRead: usage?.cache_read_input_tokens ?? 0,
});

const fatalStopReason = (stopReason: string | null) =>
  stopReason === "refusal" || stopReason === "max_tokens" || stopReason === "model_context_window_exceeded"
    ? `stop_reason: ${stopReason}`
    : null;

export function checkExpectedSections(actual: unknown, expectedSections?: readonly ExpectedSection[]): string | null {
  if (!expectedSections?.length) return null;
  if (!isRecord(actual) || !Array.isArray(actual.sections)) return "missing sections array";
  if (actual.sections.length < 1 || actual.sections.length > 4) return `expected 1 to 4 sections, got ${actual.sections.length}`;
  const used = new Set<number>();
  for (const spec of expectedSections) {
    const matchIndex = actual.sections.findIndex((entry, index) => {
      if (used.has(index) || !isRecord(entry)) return false;
      if (!deepMatches(entry.kind, spec.kind)) return false;
      if (spec.lowStockOnly !== undefined && entry.lowStockOnly !== spec.lowStockOnly) return false;
      if (spec.status !== undefined && !deepMatches(entry.status, spec.status)) return false;
      return true;
    });
    if (matchIndex === -1) return `missing expected section ${JSON.stringify(spec)}`;
    used.add(matchIndex);
  }
  return null;
}

export function scoreChoiceResponse(item: EvalPrompt, response: ChoiceResponseLike): ChoiceScore {
  const usage = readUsage(response.usage);
  const base = { id: item.id, role: item.role, prompt: item.prompt, expectedTools: item.expectedTools, expectedWidget: item.expectedWidget, usage };
  const stopFailure = fatalStopReason(response.stop_reason);
  if (stopFailure) return { ...base, actualTool: null, passed: false, reason: stopFailure };
  const block = response.content.find((entry) => entry.type === "tool_use" && typeof entry.name === "string");
  if (!block || !block.name) return { ...base, actualTool: null, passed: false, reason: `no tool_use block (stop_reason: ${response.stop_reason ?? "none"})` };
  if (!item.expectedTools.includes(block.name)) {
    return { ...base, actualTool: block.name, passed: false, reason: `chose ${block.name}, expected ${item.expectedTools.join(" or ")}` };
  }
  const argFailure = checkArguments(block.input, item.expectedArgs, item.requiredArgs)
    ?? checkExpectedSections(block.input, item.expectedSections);
  return { ...base, actualTool: block.name, passed: argFailure === null, reason: argFailure ?? "ok" };
}

export function scoreConnectorResponse(item: EvalPrompt, response: ConnectorResponseLike): ConnectorScore {
  const usage = readUsage(response.usage);
  const base = { id: item.id, prompt: item.prompt, expectedTools: item.expectedTools, usage };
  const stopFailure = fatalStopReason(response.stop_reason);
  if (stopFailure) return { ...base, actualTool: null, toolError: false, passed: false, reason: stopFailure };
  const firstUse = response.content.find((entry) => entry.type === "mcp_tool_use" && typeof entry.name === "string");
  const results = response.content.filter((entry) => entry.type === "mcp_tool_result");
  const toolError = results.some((entry) => entry.is_error === true);
  if (!firstUse || !firstUse.name) {
    return { ...base, actualTool: null, toolError, passed: false, reason: `no mcp_tool_use block (stop_reason: ${response.stop_reason ?? "none"})` };
  }
  if (!item.expectedTools.includes(firstUse.name)) {
    return { ...base, actualTool: firstUse.name, toolError, passed: false, reason: `chose ${firstUse.name}, expected ${item.expectedTools.join(" or ")}` };
  }
  const argFailure = checkArguments(firstUse.input, item.expectedArgs, item.requiredArgs)
    ?? checkExpectedSections(firstUse.input, item.expectedSections);
  if (argFailure) return { ...base, actualTool: firstUse.name, toolError, passed: false, reason: argFailure };
  if (toolError) return { ...base, actualTool: firstUse.name, toolError: true, passed: false, reason: "mcp_tool_result returned is_error: true" };
  if (firstUse.id && !results.some((entry) => entry.tool_use_id === firstUse.id)) {
    return { ...base, actualTool: firstUse.name, toolError: false, passed: false, reason: "missing mcp_tool_result for mcp_tool_use" };
  }
  return { ...base, actualTool: firstUse.name, toolError: false, passed: true, reason: "ok" };
}

export function summarizeResults(
  choiceResults: readonly ChoiceScore[],
  connectorResults: readonly ConnectorScore[],
  minPassRate = passThreshold,
) {
  const all = [...choiceResults, ...connectorResults];
  const choicePassed = choiceResults.filter((r) => r.passed).length;
  const connectorPassed = connectorResults.filter((r) => r.passed).length;
  const totalPassed = choicePassed + connectorPassed;
  const totalCount = all.length;
  const passRate = totalCount === 0 ? 0 : totalPassed / totalCount;
  const tokens = all.reduce<UsageTotals>((sum, r) => ({
    input: sum.input + r.usage.input,
    output: sum.output + r.usage.output,
    cacheCreation: sum.cacheCreation + r.usage.cacheCreation,
    cacheRead: sum.cacheRead + r.usage.cacheRead,
  }), { input: 0, output: 0, cacheCreation: 0, cacheRead: 0 });
  const pairMap = new Map<string, ConfusedPair>();
  for (const row of all) {
    if (!row.actualTool || row.expectedTools.includes(row.actualTool)) continue;
    const expected = row.expectedTools[0];
    const key = `${expected} -> ${row.actualTool}`;
    const existing = pairMap.get(key) ?? { expected, actual: row.actualTool, count: 0, promptIds: [] };
    existing.count += 1;
    existing.promptIds.push(row.id);
    pairMap.set(key, existing);
  }
  const confusedPairs = [...pairMap.values()].sort((a, b) => b.count - a.count || a.expected.localeCompare(b.expected) || a.actual.localeCompare(b.actual));
  return { choicePassed, choiceTotal: choiceResults.length, connectorPassed, connectorTotal: connectorResults.length, totalPassed, totalCount, passRate, meetsThreshold: passRate >= minPassRate, tokens, confusedPairs };
}

const pct = (passed: number, total: number) => (total === 0 ? "0.0%" : `${((passed / total) * 100).toFixed(1)}%`);
const cell = (text: string) => text.replace(/[\r\n]+/g, " ").replace(/\|/g, "\\|");

export function formatResultsMarkdown(input: { date: string; model: string; method?: string; choiceResults: readonly ChoiceScore[]; connectorResults: readonly ConnectorScore[] }): string {
  const summary = summarizeResults(input.choiceResults, input.connectorResults);
  const lines = [
    "# Stockroom Inventory — Tool & Screen Eval Results",
    "",
    `- **Date:** ${input.date}`,
    `- **Model:** \`${input.model}\``,
    ...(input.method ? [`- **How it ran:** ${input.method}`] : []),
    `- **Overall pass rate:** ${summary.totalPassed}/${summary.totalCount} (${pct(summary.totalPassed, summary.totalCount)}) — ${summary.meetsThreshold ? "PASS" : "FAIL"} (threshold: ${(passThreshold * 100).toFixed(0)}%)`,
    `- **Part 1 (choice only):** ${summary.choicePassed}/${summary.choiceTotal} (${pct(summary.choicePassed, summary.choiceTotal)})`,
    `- **Part 2 (read-only MCP connector):** ${summary.connectorPassed}/${summary.connectorTotal} (${pct(summary.connectorPassed, summary.connectorTotal)})`,
    `- **Tokens used:** input ${summary.tokens.input.toLocaleString("en-US")}, output ${summary.tokens.output.toLocaleString("en-US")}, cache write ${summary.tokens.cacheCreation.toLocaleString("en-US")}, cache read ${summary.tokens.cacheRead.toLocaleString("en-US")}`,
    "",
    "## Part 1: Tool Choice Only",
    "",
    "| ID | Role | Prompt | Expected tool(s) | Actual tool | Expected widget | Result | Reason |",
    "| --- | --- | --- | --- | --- | --- | --- | --- |",
    ...input.choiceResults.map((r) => `| ${r.id} | ${r.role} | ${cell(r.prompt)} | ${r.expectedTools.join(", ")} | ${r.actualTool ?? "—"} | ${r.expectedWidget ?? "—"} | ${r.passed ? "PASS" : "FAIL"} | ${cell(r.reason)} |`),
    "",
    "## Part 2: Read-Only MCP Connector",
    "",
    "| ID | Prompt | Expected tool(s) | Actual tool | Tool error | Result | Reason |",
    "| --- | --- | --- | --- | --- | --- | --- |",
    ...input.connectorResults.map((r) => `| ${r.id} | ${cell(r.prompt)} | ${r.expectedTools.join(", ")} | ${r.actualTool ?? "—"} | ${r.toolError ? "yes" : "no"} | ${r.passed ? "PASS" : "FAIL"} | ${cell(r.reason)} |`),
    "",
    "## Confused Tool Pairs",
    "",
    ...(summary.confusedPairs.length
      ? summary.confusedPairs.map((pair) => `- \`${pair.expected}\` -> \`${pair.actual}\` (${pair.count}x: prompts ${pair.promptIds.join(", ")})`)
      : ["- None."]),
    "",
  ];
  return lines.join("\n");
}
