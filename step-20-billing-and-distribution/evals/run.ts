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
import type { ChoiceScore, ConnectorScore, McpToolInfo } from "./scoring.ts";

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

async function main() {
  const parsedConfig = readEvalConfig(process.env);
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

  const date = new Date().toISOString().slice(0, 10);
  const markdown = formatResultsMarkdown({ date, model: config.model, choiceResults, connectorResults });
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
