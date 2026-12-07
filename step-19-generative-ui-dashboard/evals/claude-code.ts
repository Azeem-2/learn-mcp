// Runs one eval prompt through Claude Code's print mode (`claude -p`) instead of the Claude API, so the
// evals can run on a Claude plan with no API key (`npm run evals -- --via=claude-code`).
//
// Each prompt is a fresh session that sees only this server's tools: no built-in tools, no other MCP
// servers, no user or project settings, and a short neutral system prompt instead of Claude Code's own.
// Only tools marked readOnlyHint: true are allowed to run. The permission mode is "dontAsk", so any
// other tool the model picks is refused before it reaches the server: the eval still sees which tool
// the model chose, but nothing is ever written.
import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ChoiceResponseLike, ConnectorResponseLike, UsageLike } from "./scoring.ts";

const serverName = "stockroom";
const toolPrefix = `mcp__${serverName}__`;
const timeoutMs = 240_000;
const systemPrompt =
  "You are an assistant for a Stockroom user, connected to their Stockroom app through its tools. " +
  "Help with their request, using the tools when they need the app's data or actions.";

export type ClaudeCodeToolUse = { id: string; name: string; input: unknown };
export type ClaudeCodeRun = {
  toolUses: ClaudeCodeToolUse[];
  toolResults: { toolUseId: string; isError: boolean }[];
  stopReason: string | null;
  usage: UsageLike;
  costUsd: number | null;
  failure: string | null;
};

type RunOptions = {
  prompt: string;
  mcpUrl: string;
  token: string;
  model: string;
  readOnlyTools: readonly string[];
  // Choice-only prompts end as soon as the model picks its first tool, as the API's tool-choice run does.
  stopAtFirstTool: boolean;
};

// Claude Code reads these to know it is running inside another session, or to pick an API key.
// Dropping them makes the eval a plain session of its own on the Claude plan's login.
const isSessionVariable = (name: string) =>
  /^(CLAUDECODE|CLAUDE_CODE_.*|CLAUDE_PID|CLAUDE_EFFORT|ANTHROPIC_.*)$/i.test(name);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function contentBlocks(event: Record<string, unknown>): Record<string, unknown>[] {
  const message = event.message;
  if (!isRecord(message) || !Array.isArray(message.content)) return [];
  return message.content.filter(isRecord);
}

export async function runInClaudeCode(options: RunOptions): Promise<ClaudeCodeRun> {
  // The token goes in a file in a private temp folder, never on the command line, and the folder is deleted afterwards.
  const workDir = await mkdtemp(path.join(tmpdir(), "stockroom-eval-"));
  const mcpConfigPath = path.join(workDir, "mcp.json");
  await writeFile(mcpConfigPath, JSON.stringify({
    mcpServers: { [serverName]: { type: "http", url: options.mcpUrl, headers: { Authorization: `Bearer ${options.token}` } } },
  }), { mode: 0o600 });

  const run: ClaudeCodeRun = { toolUses: [], toolResults: [], stopReason: null, usage: {}, costUsd: null, failure: null };
  const args = [
    "-p",
    "--output-format", "stream-json",
    "--verbose",
    "--model", options.model,
    "--effort", "low",
    "--mcp-config", mcpConfigPath,
    "--strict-mcp-config",
    "--tools", "",
    "--setting-sources", "local",
    "--permission-mode", "dontAsk",
    "--permission-prompts", "none",
    "--allowedTools", options.readOnlyTools.map((name) => toolPrefix + name).join(","),
    "--no-session-persistence",
    "--system-prompt", systemPrompt,
  ];
  const env = { ...process.env };
  for (const name of Object.keys(env)) if (isSessionVariable(name)) delete env[name];

  try {
    await new Promise<void>((resolve) => {
      const child = spawn("claude", args, { cwd: workDir, env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
      let buffered = "";
      let stderr = "";
      let stoppedEarly = false;
      const timer = setTimeout(() => { run.failure = `timed out after ${timeoutMs / 1000}s`; child.kill(); }, timeoutMs);

      const handle = (line: string) => {
        let event: unknown;
        try { event = JSON.parse(line); } catch { return; }
        if (!isRecord(event)) return;
        if (event.type === "assistant") {
          for (const block of contentBlocks(event)) {
            if (block.type !== "tool_use" || typeof block.name !== "string" || !block.name.startsWith(toolPrefix)) continue;
            run.toolUses.push({ id: String(block.id ?? ""), name: block.name.slice(toolPrefix.length), input: block.input });
            if (options.stopAtFirstTool && !stoppedEarly) { stoppedEarly = true; run.stopReason = "tool_use"; child.kill(); }
          }
        } else if (event.type === "user") {
          for (const block of contentBlocks(event)) {
            if (block.type === "tool_result" && typeof block.tool_use_id === "string") {
              run.toolResults.push({ toolUseId: block.tool_use_id, isError: block.is_error === true });
            }
          }
        } else if (event.type === "result") {
          if (isRecord(event.usage)) run.usage = event.usage as UsageLike;
          if (typeof event.total_cost_usd === "number") run.costUsd = event.total_cost_usd;
          run.stopReason ??= typeof event.stop_reason === "string" ? event.stop_reason : "end_turn";
          if (event.is_error === true && !run.failure) run.failure = `Claude Code reported an error (${String(event.subtype ?? "unknown")})`;
        }
      };

      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        buffered += chunk;
        let newline: number;
        while ((newline = buffered.indexOf("\n")) >= 0) {
          handle(buffered.slice(0, newline).trim());
          buffered = buffered.slice(newline + 1);
        }
      });
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (chunk: string) => { stderr += chunk; });
      child.on("error", (error) => { run.failure = `could not start claude: ${error.message}`; clearTimeout(timer); resolve(); });
      child.on("close", (code) => {
        clearTimeout(timer);
        if (buffered.trim()) handle(buffered.trim());
        if (code !== 0 && !stoppedEarly && !run.failure) run.failure = `claude exited with code ${code}: ${stderr.trim().slice(0, 200)}`;
        resolve();
      });
      // The prompt goes in on standard input, so no shell quoting can change it.
      child.stdin.end(options.prompt);
    });
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
  return run;
}

// The two views the existing scorers expect: the first tool the model chose, and the tool calls with their results.
export function asChoiceResponse(run: ClaudeCodeRun): ChoiceResponseLike {
  const first = run.toolUses[0];
  return {
    stop_reason: first ? "tool_use" : run.failure ?? run.stopReason,
    content: first ? [{ type: "tool_use", name: first.name, input: first.input }] : [],
    usage: run.usage,
  };
}

export function asConnectorResponse(run: ClaudeCodeRun): ConnectorResponseLike {
  return {
    stop_reason: run.failure ?? run.stopReason,
    content: [
      ...run.toolUses.map((use) => ({ type: "mcp_tool_use", id: use.id, name: use.name, input: use.input })),
      ...run.toolResults
        .filter((result) => run.toolUses.some((use) => use.id === result.toolUseId))
        .map((result) => ({ type: "mcp_tool_result", tool_use_id: result.toolUseId, is_error: result.isError })),
    ],
    usage: run.usage,
  };
}
