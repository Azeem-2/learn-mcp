import { exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it, vi } from "vitest";
import * as serverModule from "../src/server";

const endpoint = new URL("http://localhost/mcp");
const protocolVersion = "2026-07-28";
const legacyVersion = "2025-11-25";
const clientInfo = { name: "step-01-tests", version: "1.0.0" };

type ToolCall = {
  name: "greet" | "get_time";
  arguments?: Record<string, unknown>;
};

function postRpc(message: object, protocolHeaders: Record<string, string>) {
  return exports.default.fetch(endpoint.href, {
    method: "POST",
    headers: {
      // A service-binding request needs the Host header a real HTTP client sends.
      host: endpoint.host,
      ...protocolHeaders,
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
    },
    body: JSON.stringify({ jsonrpc: "2.0", ...message }),
  });
}

function sendMcpRequest(id: number, method: "tools/list" | "tools/call", call?: ToolCall) {
  // The modern protocol routes from the headers and verifies they match the body.
  return postRpc({
    id,
    method,
    params: {
      ...call,
      _meta: {
        "io.modelcontextprotocol/protocolVersion": protocolVersion,
        "io.modelcontextprotocol/clientInfo": clientInfo,
        "io.modelcontextprotocol/clientCapabilities": {},
      },
    },
  }, {
    "mcp-protocol-version": protocolVersion,
    "mcp-method": method,
    ...(call && { "mcp-name": call.name }),
  });
}

function sendLegacyGreeting(id: number, name: string) {
  // After initialize, the older client sends its negotiated version on each POST.
  return postRpc(
    { id, method: "tools/call", params: { name: "greet", arguments: { name } } },
    { "mcp-protocol-version": legacyVersion },
  );
}

async function readLegacyReply(response: Response): Promise<unknown> {
  if (!response.headers.get("content-type")?.startsWith("text/event-stream")) {
    return response.json();
  }

  // Read the entire stream so the SDK can close this request's transport.
  const stream = await response.text();
  const message = stream.split(/\r?\n/).find((line) => line.startsWith("data:"));
  if (!message) throw new Error("Expected a JSON-RPC message in the legacy event stream.");
  return JSON.parse(message.slice("data:".length));
}

async function callTool(id: number, name: ToolCall["name"], args: ToolCall["arguments"]) {
  const response = await sendMcpRequest(id, "tools/call", { name, arguments: args });
  expect(response.status).toBe(200);
  expect(response.headers.get("mcp-session-id")).toBeNull();
  return response.json();
}

function expectGreeting(body: unknown, id: number, name: string) {
  const greeting = `Hello, ${name}!`;
  expect(body).toMatchObject({
    jsonrpc: "2.0",
    id,
    result: {
      content: [{ type: "text", text: greeting }],
      structuredContent: { name, greeting },
    },
  });
}

describe("Stockroom MCP Worker", () => {
  const factorySpy = vi.spyOn(serverModule, "createServer");

  beforeAll(async () => {
    // Load the Worker and its dependencies before the timed HTTP assertions.
    await import("../src/index");
  }, 20_000);

  it("lists both tools with input and output schemas and read-only annotations", async () => {
    const response = await sendMcpRequest(1, "tools/list");
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      jsonrpc: "2.0",
      id: 1,
      result: {
        tools: [
          {
            name: "greet",
            title: "Greet by name",
            inputSchema: {
              type: "object",
              required: ["name"],
              additionalProperties: false,
              properties: { name: { type: "string", minLength: 1, maxLength: 100 } },
            },
            outputSchema: { type: "object", required: ["name", "greeting"], additionalProperties: false },
            annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
          },
          {
            name: "get_time",
            title: "Get current time",
            inputSchema: { type: "object", additionalProperties: false, properties: { timezone: { type: "string" } } },
            outputSchema: { type: "object", required: ["timezone", "isoTime", "localTime"] },
            annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
          },
        ],
      },
    });
  });

  it("greets an international name after trimming whitespace", async () => {
    expectGreeting(await callTool(2, "greet", { name: "  Ámina  " }), 2, "Ámina");
  });

  it("accepts exactly 100 Unicode code points, including supplementary characters", async () => {
    const name = "𠮷".repeat(100);
    expectGreeting(await callTool(2, "greet", { name }), 2, name);
  });

  it.each([
    {},
    { name: "  " },
    { name: 42 },
    { name: "A".repeat(101) },
    { name: "Amina", extra: true },
  ])("rejects invalid greet arguments (%j)", async (args) => {
    expect(await callTool(3, "greet", args)).toMatchObject({ id: 3, result: { isError: true } });
  });

  it.each([
    ["Amina\u0000", /cannot contain control characters/],
    ["\tAmina\n", /cannot contain control characters/],
    ["Ami\u0085na", /cannot contain control characters/],
    ["  ", /at least one non-space character/],
    [` ${"𠮷".repeat(100)}`, /at most 100 characters/],
  ])("returns an actionable error for invalid name %j", async (name, message) => {
    expect(await callTool(3, "greet", { name })).toMatchObject({
      id: 3,
      result: { isError: true, content: [{ type: "text", text: expect.stringMatching(message) }] },
    });
  });

  it.each([
    [undefined, "UTC"],
    ["Asia/Karachi", "Asia/Karachi"],
    ["asia/karachi", "Asia/Karachi"],
    ["us/eastern", new Intl.DateTimeFormat("en", { timeZone: "US/Eastern" }).resolvedOptions().timeZone],
  ])("returns the current time for %s", async (timezone, expectedZone) => {
    const before = Date.now();
    const response = await sendMcpRequest(4, "tools/call", {
      name: "get_time",
      arguments: timezone === undefined ? undefined : { timezone },
    });
    expect(response.status).toBe(200);
    const body = await response.json<{
      id: number;
      result: { content: unknown; structuredContent: { timezone: string; isoTime: string; localTime: string } };
    }>();
    expect(body.id).toBe(4);
    const { structuredContent: time, content } = body.result;
    expect(time.timezone).toBe(expectedZone);
    const instant = new Date(time.isoTime);
    expect(instant.toISOString()).toBe(time.isoTime);
    expect(instant.getTime()).toBeGreaterThanOrEqual(before);
    expect(instant.getTime()).toBeLessThanOrEqual(Date.now());
    expect(time.localTime).toBe(new Intl.DateTimeFormat("en-GB", {
      timeZone: expectedZone,
      dateStyle: "medium",
      timeStyle: "long",
      hourCycle: "h23",
    }).format(instant));
    expect(content).toEqual([{ type: "text", text: `The time in ${expectedZone} is ${time.localTime}.` }]);
  });

  it.each(["Mars/Olympus", "+05:00", 42])("rejects invalid timezones (%s)", async (timezone) => {
    expect(await callTool(5, "get_time", { timezone })).toMatchObject({ id: 5, result: { isError: true } });
  });

  it("returns 404 outside /mcp", async () => {
    const response = await exports.default.fetch("http://localhost/other");
    expect(response.status).toBe(404);
  });

  it.each([
    ["Host", { host: "untrusted.example" }],
    ["Origin", { origin: "https://untrusted.example" }],
  ] as const)("rejects an untrusted %s header", async (_header, headers) => {
    const response = await postRpc({ id: 6, method: "tools/list" }, headers);
    expect(response.status).toBe(403);
  });

  it("keeps all 20 concurrent modern greet responses matched to their own requests", async () => {
    const names = Array.from({ length: 20 }, (_, index) => `Person ${index + 1}`);
    const results = await Promise.all(names.map((name, id) => callTool(id, "greet", { name })));

    expect(results).toHaveLength(20);
    for (const [id, name] of names.entries()) {
      expectGreeting(results[id], id, name);
    }
  });

  it("supports the 2025-11-25 initialize sequence and a tool call without a session ID", async () => {
    const initialize = await postRpc({
      id: 7,
      method: "initialize",
      params: { protocolVersion: legacyVersion, clientInfo, capabilities: {} },
    }, {});
    expect(initialize.status).toBe(200);
    expect(initialize.headers.get("mcp-session-id")).toBeNull();
    expect(await readLegacyReply(initialize)).toMatchObject({
      jsonrpc: "2.0",
      id: 7,
      result: { protocolVersion: legacyVersion, capabilities: { tools: {} } },
    });

    const initialized = await postRpc(
      { method: "notifications/initialized" },
      { "mcp-protocol-version": legacyVersion },
    );
    expect(initialized.status).toBe(202);
    expect(initialized.headers.get("mcp-session-id")).toBeNull();
    expect(await initialized.text()).toBe("");

    const call = await sendLegacyGreeting(8, "Amina");
    expect(call.status).toBe(200);
    expect(call.headers.get("mcp-session-id")).toBeNull();
    expectGreeting(await readLegacyReply(call), 8, "Amina");
  });

  it("keeps all 20 concurrent 2025-11-25 greet responses isolated", async () => {
    const requests = Array.from({ length: 20 }, (_, index) => ({
      id: index + 101,
      name: `Legacy person ${index + 1}`,
    }));
    // Leave all calls overlapping so sharing a single transport owner is detectable.
    const results = await Promise.all(requests.map(async ({ id, name }) => {
      const response = await sendLegacyGreeting(id, name);
      return {
        status: response.status,
        sessionId: response.headers.get("mcp-session-id"),
        body: await readLegacyReply(response),
      };
    }));

    expect(results.map(({ status }) => status)).toEqual(requests.map(() => 200));
    for (const [index, { id, name }] of requests.entries()) {
      expect(results[index].sessionId).toBeNull();
      expectGreeting(results[index].body, id, name);
    }
  });

  it("creates a distinct server for every request on both protocol paths", async () => {
    factorySpy.mockClear();
    await Promise.all([
      callTool(201, "greet", { name: "Modern one" }),
      callTool(202, "greet", { name: "Modern two" }),
      sendLegacyGreeting(203, "Legacy one").then(readLegacyReply),
      sendLegacyGreeting(204, "Legacy two").then(readLegacyReply),
    ]);
    expect(factorySpy).toHaveBeenCalledTimes(4);
    expect(new Set(factorySpy.mock.results.map(({ value }) => value)).size).toBe(4);
  });
});
