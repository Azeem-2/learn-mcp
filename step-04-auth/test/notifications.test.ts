import { env } from "cloudflare:workers";
import { createMcpHandler } from "agents/mcp/server";
import type { StatelessMcpHandler } from "agents/mcp/server";
import { beforeAll, expect, it, vi } from "vitest";
import type { NotesStorage } from "../src/notes";
import { createServer } from "../src/server";
import entrypoint from "../src/index";
import { actAs, mcpRequest, readRpc } from "./mcp-http";
import { connect } from "./oauth";
import type { Person } from "./oauth";

let ada: Person;
beforeAll(async () => {
  ada = await connect("Ada");
  actAs(ada);
});

const fixture = { accountName: "Fictional Harbor Foods", title: "Test follow-up", body: "Send the sample price list." };
const missingId = "note_00000000-0000-4000-8000-000000000000";
const correlation = "io.modelcontextprotocol/subscriptionId";
type FetchMcp = (request: Request) => Promise<Response>;
type Notification = {
  method: string;
  params: { notifications?: object; _meta: Record<string, unknown> };
};
type Result = { isError?: boolean; structuredContent?: { note: { id: string } } };

// Call the real entry point directly in workerd. The test pool's RPC export
// proxy cannot carry a live stream across its separate request I/O contexts.
const worker: FetchMcp = (request) => entrypoint.fetch(request);

async function tool(fetchMcp: FetchMcp, name: string, args: object) {
  const response = await fetchMcp(mcpRequest(201, "tools/call", { name, arguments: args }));
  expect(response.status).toBe(200);
  expect(response.headers.get("mcp-session-id")).toBeNull();
  const { result } = await readRpc<{ result: Result }>(response);
  return result;
}

async function openStream(fetchMcp: FetchMcp, id: number) {
  const response = await fetchMcp(mcpRequest(id, "subscriptions/listen", {
    notifications: { resourcesListChanged: true, promptsListChanged: true },
  }));
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toMatch(/^text\/event-stream/);
  expect(response.headers.get("mcp-session-id")).toBeNull();

  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  async function next(): Promise<Notification> {
    while (true) {
      const boundary = buffer.indexOf("\n\n");
      if (boundary !== -1) {
        const frame = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        const data = frame.split("\n").find((line) => line.startsWith("data:"));
        if (data) return JSON.parse(data.slice("data:".length)) as Notification;
      } else {
        const { value, done } = await reader.read();
        if (done) throw new Error("Subscription closed before the expected frame.");
        buffer += decoder.decode(value, { stream: true });
      }
    }
  }

  const stop = () => reader.cancel();
  try {
    expect(await within(next())).toMatchObject({
      method: "notifications/subscriptions/acknowledged",
      params: { notifications: { resourcesListChanged: true }, _meta: { [correlation]: id } },
    });
  } catch (error) {
    await stop();
    throw error;
  }
  return { next, stop, reader };
}

async function within<T>(pending: Promise<T>): Promise<T> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([pending, new Promise<never>((_, reject) => {
      timeout = setTimeout(() => reject(new Error("Timed out waiting for a subscription frame.")), 2_000);
    })]);
  } finally {
    clearTimeout(timeout);
  }
}

function expectChange(frame: Notification, id: number) {
  expect(frame).toMatchObject({
    method: "notifications/resources/list_changed",
    params: { _meta: { [correlation]: id } },
  });
}

it("streams a correlated list change after creation and deletion on the production entry point", async () => {
  const stream = await openStream(worker, 101);
  try {
    const created = await tool(worker, "create_note", fixture);
    const id = created.structuredContent!.note.id;
    expectChange(await within(stream.next()), 101);
    const deleted = await tool(worker, "delete_note", { id });
    expect(deleted.structuredContent).toEqual({ id, deleted: true });
    expectChange(await within(stream.next()), 101);
  } finally {
    await stream.stop();
  }
});

it("rejects unsupported filters and cancels the response body without affecting a new listener", async () => {
  const unsupported = await worker(mcpRequest(103, "subscriptions/listen", {
    notifications: { promptsListChanged: true, resourceSubscriptions: [`note://${missingId}`] },
  }));
  expect(unsupported.status).toBe(200);
  const terminalStream = await unsupported.text();
  expect(terminalStream).toContain("notifications/subscriptions/acknowledged");
  expect(terminalStream).toContain('"notifications":{}');
  expect(terminalStream).toContain('"resultType":"complete"');

  const cancelled = await openStream(worker, 104);
  await cancelled.stop();
  expect((await cancelled.reader.read()).done).toBe(true);

  const fresh = await openStream(worker, 105);
  try {
    const result = await tool(worker, "create_note", fixture);
    expect(result.isError).not.toBe(true);
    expectChange(await within(fresh.next()), 105);
    await tool(worker, "delete_note", { id: result.structuredContent!.note.id });
    expectChange(await within(fresh.next()), 105);
  } finally {
    await fresh.stop();
  }
});

it("keeps the stream quiet for rejected operations and failed KV mutations", async () => {
  const record = await tool(worker, "create_note", fixture);
  const id = record.structuredContent!.note.id;
  const fail = () => { throw new Error("private-fault"); };
  const storage: NotesStorage = {
    get: env.NOTES.get.bind(env.NOTES),
    list: env.NOTES.list.bind(env.NOTES),
    put: fail,
    delete: fail,
  };
  const handler: StatelessMcpHandler = createMcpHandler(() => createServer({ NOTES: storage, AUTH_DB: env.AUTH_DB }, { ...ada, role: "admin" }, () => handler.notify.resourcesChanged()), { route: "/mcp" });
  const stream = await openStream(handler.fetch, 106);
  try {
    expect((await tool(handler.fetch, "create_note", { ...fixture, title: "" })).isError).toBe(true);
    expect((await tool(handler.fetch, "delete_note", { id: missingId })).isError).toBe(true);
    expect((await tool(handler.fetch, "create_note", fixture)).isError).toBe(true);
    expect((await tool(handler.fetch, "delete_note", { id })).isError).toBe(true);
    const pending = stream.next().catch((error: unknown) => error);
    const silence = Symbol("quiet");
    // The in-process notifier delivers synchronously. Allow time for any frame to reach the reader.
    expect(await Promise.race([pending, new Promise((resolve) => setTimeout(resolve, 150, silence))])).toBe(silence);
    handler.notify.resourcesChanged();
    expectChange(await within(pending) as Notification, 106);
    expect(await env.NOTES.get(ada.prefix + id)).not.toBeNull();
  } finally {
    await stream.stop();
    await tool(worker, "delete_note", { id });
  }
});

it("keeps successful KV results successful when notification publication throws", async () => {
  const announce = vi.fn(() => { throw new Error("private-notify-fault"); });
  const handler = createMcpHandler(() => createServer(env, { ...ada, role: "admin" }, announce), { route: "/mcp" });
  const created = await tool(handler.fetch, "create_note", fixture);
  const id = created.structuredContent!.note.id;
  expect(await env.NOTES.get(ada.prefix + id)).not.toBeNull();
  const deleted = await tool(handler.fetch, "delete_note", { id });
  expect(deleted.structuredContent).toEqual({ id, deleted: true });
  expect(await env.NOTES.get(ada.prefix + id)).toBeNull();
  expect(announce).toHaveBeenCalledTimes(2);
  expect(JSON.stringify([created, deleted])).not.toContain("private-notify-fault");
});

it("sends change notices only to the person whose notes changed, not to colleagues or other companies", async () => {
  const ben = await connect("Ben");
  await env.AUTH_DB.prepare("INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES ('colleague', ?, ?, 'member', ?)")
    .bind(ada.orgId, ben.userId, new Date().toISOString()).run();
  const colleague = await connect("Ben", { browser: ben.browser, orgId: ada.orgId });
  actAs(ada);
  const stream = await openStream(worker, 301);
  try {
    for (const person of [ben, colleague]) {
      actAs(person);
      expect((await tool(worker, "create_note", fixture)).isError).not.toBe(true);
    }
    const frame = stream.next();
    const quiet = await Promise.race([frame.then(() => "notified"), new Promise((resolve) => setTimeout(resolve, 300, "quiet"))]);
    expect(quiet).toBe("quiet");
    actAs(ada);
    await tool(worker, "create_note", fixture);
    expect((await within(frame)).method).toBe("notifications/resources/list_changed");
  } finally {
    await stream.stop();
    actAs(ada);
  }
});
