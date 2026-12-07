import { expect } from "vitest";
import { fetchWorker } from "./oauth";

export const modern = "2026-07-28";
export const legacy = "2025-11-25";
export type Caller = { token: string };
export type ToolResult = { isError?: boolean; content: { type: string; text: string }[]; structuredContent?: any }; // Test-only: each test checks the fields it reads.

export function mcpRequest({ token }: Caller, method: string, params: Record<string, unknown> = {}, version = modern, id = 1) {
  const headers = new Headers({
    host: "localhost",
    authorization: `Bearer ${token}`,
    accept: "application/json, text/event-stream",
    "content-type": "application/json",
    "mcp-protocol-version": version,
  });
  if (version === modern) {
    const target = method === "resources/read" ? params.uri : params.name;
    headers.set("mcp-method", method);
    if (typeof target === "string") headers.set("mcp-name", target);
    params = {
      ...params,
      _meta: {
        "io.modelcontextprotocol/protocolVersion": version,
        "io.modelcontextprotocol/clientInfo": { name: "tests", version: "1.0.0" },
        "io.modelcontextprotocol/clientCapabilities": {},
      },
    };
  }
  return new Request("http://localhost/mcp", { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id, method, params }) });
}

export async function readRpc<T>(response: Response): Promise<T> {
  if (!response.headers.get("content-type")?.startsWith("text/event-stream")) return response.json<T>();
  const message = (await response.text()).split(/\r?\n/).find((line) => line.startsWith("data:"));
  if (!message) throw new Error("Expected a JSON-RPC message in the legacy event stream.");
  return JSON.parse(message.slice("data:".length)) as T;
}

export async function rpc(caller: Caller, method: string, params = {}, version = modern, id = 1) {
  const response = await fetchWorker(mcpRequest(caller, method, params, version, id));
  expect(response.status).toBe(200);
  expect(response.headers.get("mcp-session-id")).toBeNull();
  const reply = await readRpc<{ id: number; result?: any; error?: { code: number; message: string } }>(response);
  expect(reply.id).toBe(id);
  return reply;
}

export async function callTool(caller: Caller, name: string, args = {}, version = modern, id = 1): Promise<ToolResult> {
  return (await rpc(caller, "tools/call", { name, arguments: args }, version, id)).result;
}
