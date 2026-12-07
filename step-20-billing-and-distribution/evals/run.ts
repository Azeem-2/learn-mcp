// Runs the two-part tool and widget eval set against staging and writes evals/results.md.
// Settings come from .dev.vars (via `node --env-file-if-exists=.dev.vars evals/run.ts`).
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import Anthropic from "@anthropic-ai/sdk";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import {
  evalBaselineSchema,
  evalPromptsFileSchema,
  formatResultsMarkdown,
  readEvalConfig,
  readOnlyToolConfigs,
  requiredPassRate,
  scoreChoiceResponse,
  scoreConnectorResponse,
  summarizeResults,
  toAnthropicTools,
} from "./scoring.ts";
import type { ChoiceScore, ConnectorScore, EvalConfig, EvalPrompt, McpToolInfo } from "./scoring.ts";
import { asChoiceResponse, asConnectorResponse, runInClaudeCode } from "./claude-code.ts";

const evalsDir = import.meta.dirname;
const baselinePath = path.join(evalsDir, "baseline.json");
const mcpServerName = "stockroom";

function readArg(flag: string): string | undefined {
  const index = process.argv.indexOf(flag);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

function resolveEvalPaths() {
  const requested = readArg("--prompts") ?? process.env.EVAL_PROMPTS_FILE;
  const promptsPath = requested ? path.resolve(requested) : path.join(evalsDir, "prompts.json");
  const requestedOut = readArg("--out");
  const stem = path.basename(promptsPath, path.extname(promptsPath));
  const resultsPath = requestedOut
    ? path.resolve(requestedOut)
    : path.join(evalsDir, stem === "prompts" ? "results.md" : `${stem}-results.md`);
  return { promptsPath, resultsPath };
}

async function listStagingTools(url: string, token: string): Promise<McpToolInfo[]> {
  const transport = new StreamableHTTPClientTransport(new URL(url), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  });
  const client = new Client(
    { name: "learn-mcp-step-20-evals", version: "1.0.0" },
    { versionNegotiation: { mode: "auto" } },
  );
  await client.connect(transport);
  try {
    const tools: McpToolInfo[] = [];
    let cursor: string | undefined;
    do {
      const page = await client.listTools(cursor ? { cursor } : undefined);
      for (const tool of page.tools) {
        tools.push({
          name: tool.name,
          description: tool.description,
          inputSchema: tool.inputSchema as Record<string, unknown>,
          annotations: tool.annotations,
        });
      }
      cursor = page.nextCursor;
    } while (cursor);
    return tools;
  } finally {
    await client.close().catch(() => {});
  }
}

// --via=claude-api (the default) sends each prompt to the Claude API; --via=claude-code runs it in Claude Code instead.
function readVia(): "claude-api" | "claude-code" {
  const via = process.argv.find((arg) => arg.startsWith("--via="))?.slice("--via=".length) ?? "claude-api";
  if (via !== "claude-api" && via !== "claude-code") throw new Error("--via must be claude-api or claude-code");
  return via;
}

const claudeCodeMethod =
  "Claude Code in print mode (`claude -p`), one fresh session per prompt on a Claude plan with no API key. " +
  "Each session saw only this server's tools: no built-in tools, no other MCP server, no user or project settings. " +
  "Only tools marked read-only could run; any other tool the model chose was refused before it reached the server. " +
  "A connector prompt's one session is scored for both parts. A choice-only prompt stopped at its first tool, so its tokens aren't counted.";

// The Claude API run: Part 1 offers the tools without running them, Part 2 lets the API's MCP connector call the read-only ones.
async function runThroughApi(
  config: EvalConfig,
  prompts: readonly EvalPrompt[],
  connectorPrompts: readonly EvalPrompt[],
  anthropicTools: ReturnType<typeof toAnthropicTools>,
  readOnlyConfigs: ReturnType<typeof readOnlyToolConfigs>,
) {
  if (!config.anthropicApiKey) throw new Error("ANTHROPIC_API_KEY is needed for --via=claude-api.");
  // Let the SDK handle retries with its defaults. Never set temperature, tool_choice, or thinking.
  const anthropic = new Anthropic({ apiKey: config.anthropicApiKey });

  const choiceResults: ChoiceScore[] = [];
  for (const item of prompts) {
    const response = await anthropic.messages.create({
      model: config.model,
      max_tokens: 4096,
      output_config: { effort: "low" },
      tools: anthropicTools,
      messages: [{ role: "user", content: item.prompt }],
    });
    const score = scoreChoiceResponse(item, response);
    choiceResults.push(score);
    console.log(`[choice ${score.id}] ${score.passed ? "PASS" : "FAIL"} ${score.actualTool ?? "none"} (${score.reason})`);
  }

  const connectorResults: ConnectorScore[] = [];
  for (const item of connectorPrompts) {
    const response = await anthropic.beta.messages.create({
      model: config.model,
      max_tokens: 4096,
      output_config: { effort: "low" },
      betas: ["mcp-client-2025-11-20"],
      mcp_servers: [{
        type: "url",
        url: config.stagingMcpUrl,
        name: mcpServerName,
        authorization_token: config.stagingToken,
      }],
      tools: [{
        type: "mcp_toolset",
        mcp_server_name: mcpServerName,
        default_config: { enabled: false },
        configs: readOnlyConfigs,
      }],
      messages: [{ role: "user", content: item.prompt }],
    });
    const score = scoreConnectorResponse(item, response);
    connectorResults.push(score);
    console.log(`[connector ${score.id}] ${score.passed ? "PASS" : "FAIL"} ${score.actualTool ?? "none"} (${score.reason})`);
  }
  return { choiceResults, connectorResults };
}

// The Claude Code run (see claude-code.ts). Each prompt is one fresh session, scored with the same functions as the API run.
async function runThroughClaudeCode(config: EvalConfig, prompts: readonly EvalPrompt[], readOnlyTools: readonly string[]) {
  const choiceResults: ChoiceScore[] = [];
  const connectorResults: ConnectorScore[] = [];
  let costUsd = 0;
  for (const item of prompts) {
    const run = await runInClaudeCode({
      prompt: item.prompt,
      mcpUrl: config.stagingMcpUrl,
      token: config.stagingToken,
      model: config.model,
      readOnlyTools,
      stopAtFirstTool: !item.connector,
    });
    if (run.failure) console.warn(`[${item.id}] ${run.failure}`);
    costUsd += run.costUsd ?? 0;
    const choice = scoreChoiceResponse(item, asChoiceResponse(run));
    choiceResults.push(choice);
    console.log(`[choice ${choice.id}] ${choice.passed ? "PASS" : "FAIL"} ${choice.actualTool ?? "none"} (${choice.reason})`);
    if (item.connector) {
      const connector = scoreConnectorResponse(item, asConnectorResponse(run));
      connectorResults.push(connector);
      console.log(`[connector ${connector.id}] ${connector.passed ? "PASS" : "FAIL"} ${connector.actualTool ?? "none"} (${connector.reason})`);
    }
  }
  console.log(`Claude Code reported $${costUsd.toFixed(2)} of usage for the sessions that ran to the end, counted against the Claude plan.`);
  return { choiceResults, connectorResults };
}

async function main() {
  const via = readVia();
  const parsedConfig = readEvalConfig(process.env, { apiKeyRequired: via === "claude-api" });
  if (!parsedConfig.ok) {
    if (parsedConfig.missing.length) {
      console.error(`Missing required setting(s) in .dev.vars or environment: ${parsedConfig.missing.join(", ")}`);
    } else {
      console.error(`Invalid setting: ${parsedConfig.invalid}`);
    }
    process.exit(1);
  }
  const { config } = parsedConfig;

  const { promptsPath, resultsPath } = resolveEvalPaths();
  const rawPrompts = JSON.parse(await readFile(promptsPath, "utf8")) as unknown;
  const { prompts } = evalPromptsFileSchema.parse(rawPrompts);
  const rawBaseline = JSON.parse(await readFile(baselinePath, "utf8")) as unknown;
  const baseline = evalBaselineSchema.parse(rawBaseline);
  const minPassRate = requiredPassRate(baseline);
  const connectorPrompts = prompts.filter((item) => item.connector);

  const mcpTools = await listStagingTools(config.stagingMcpUrl, config.stagingToken);
  const anthropicTools = toAnthropicTools(mcpTools);
  const readOnlyConfigs = readOnlyToolConfigs(mcpTools);
  if (Object.keys(readOnlyConfigs).length === 0) {
    console.error("Staging server exposed no tools with readOnlyHint: true.");
    process.exit(1);
  }

  const { choiceResults, connectorResults } = via === "claude-code"
    ? await runThroughClaudeCode(config, prompts, Object.keys(readOnlyConfigs))
    : await runThroughApi(config, prompts, connectorPrompts, anthropicTools, readOnlyConfigs);

  const date = new Date().toISOString().slice(0, 10);
  const markdown = formatResultsMarkdown({
    date,
    model: config.model,
    method: via === "claude-code" ? claudeCodeMethod : undefined,
    choiceResults,
    connectorResults,
  });
  await writeFile(resultsPath, markdown, "utf8");

  const summary = summarizeResults(choiceResults, connectorResults, minPassRate);
  const percent = (summary.passRate * 100).toFixed(1);
  const baselinePercent = (minPassRate * 100).toFixed(1);
  console.log(`\nWrote ${path.relative(process.cwd(), resultsPath)}: ${summary.totalPassed}/${summary.totalCount} (${percent}%) on ${config.model} (baseline: ${baselinePercent}%).`);
  if (!summary.meetsThreshold) {
    console.error(`Pass rate ${percent}% fell below the saved baseline of ${baselinePercent}% in evals/baseline.json.`);
    process.exit(1);
  }
}

await main();
