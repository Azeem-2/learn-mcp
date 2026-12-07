export const modern = "2026-07-28";
export const legacy = "2025-11-25";
export const clientInfo = { name: "step-04-tests", version: "1.0.0" };

let authorization = "";

// Every request after this call is sent with this person's access token.
export function actAs({ token }: { token: string }) {
  authorization = `Bearer ${token}`;
}

export function mcpRequest(id: number, method: string, params: Record<string, unknown> = {}, version = modern) {
  const headers = new Headers({
    host: "localhost",
    authorization,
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
        "io.modelcontextprotocol/clientInfo": clientInfo,
        "io.modelcontextprotocol/clientCapabilities": {},
      },
    };
  }
  return new Request("http://localhost/mcp", {
    method: "POST",
    headers,
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
  });
}

export async function readRpc<T>(response: Response): Promise<T> {
  if (!response.headers.get("content-type")?.startsWith("text/event-stream")) return response.json<T>();
  const message = (await response.text()).split(/\r?\n/).find((line) => line.startsWith("data:"));
  if (!message) throw new Error("Expected a JSON-RPC message in the legacy event stream.");
  return JSON.parse(message.slice("data:".length)) as T;
}
