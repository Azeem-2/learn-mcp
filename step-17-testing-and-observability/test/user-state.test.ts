import { createMcpHandler } from "agents/mcp/server";
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, expect, it, vi } from "vitest";
import { copyDemo } from "../scripts/copy-demo";
import { createServer } from "../src/server";
import type { Tenant } from "../src/tenant";
import { draftTtlMs, rateWindowMs, userStateFor, writeRateLimit } from "../src/user-state";
import { callConfirmedTool, callTool, legacy, mcpRequest, modern, readRpc } from "./mcp-http";
import type { ToolResult } from "./mcp-http";
import { connect } from "./oauth";
import type { Person } from "./oauth";
import { envWith, sql, urls } from "./sql";

let ada: Person;
let ben: Person;
let oliveId: number;
let saltId: number;

const orderCount = async (orgId: string) =>
  (await sql("SELECT count(*)::integer AS n FROM orders WHERE org_id = $1", [orgId]))[0].n as number;

const join = (orgId: string, userId: string, role: string) => env.AUTH_DB
  .prepare("INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)")
  .bind(crypto.randomUUID(), orgId, userId, role, new Date().toISOString()).run();

async function setClock(person: Pick<Person, "orgId" | "userId">, getNow: () => number) {
  await runInDurableObject(userStateFor(env, person), (instance) => {
    instance.now = getNow;
  });
}

async function resetUserState(...people: Pick<Person, "orgId" | "userId">[]) {
  for (const person of people) {
    await runInDurableObject(userStateFor(env, person), async (instance, state) => {
      instance.now = () => Date.now();
      await state.storage.deleteAlarm();
      await state.storage.deleteAll();
    });
  }
}

async function callWithEnv(person: Person, customEnv: Env, name: string, args: Record<string, unknown> = {}): Promise<ToolResult> {
  const tenant: Tenant = { ...person, role: "admin", tier: "shared", database: "HYPERDRIVE" };
  const handler = createMcpHandler(() => createServer(customEnv, tenant), { route: "/mcp" });
  const response = await handler.fetch(mcpRequest(person, "tools/call", { name, arguments: args }));
  expect(response.status).toBe(200);
  return (await readRpc<{ result: ToolResult }>(response)).result;
}

beforeAll(async () => {
  [ada, ben] = [await connect("Ada"), await connect("Ben")];
  await copyDemo(urls.owner, ada.orgId);
  await copyDemo(urls.owner, ben.orgId);
  const catalog = (await callTool(ada, "list_catalog")).structuredContent;
  oliveId = catalog.products.find(({ name }: { name: string }) => name === "Olive oil 500 ml").id;
  saltId = catalog.products.find(({ name }: { name: string }) => name === "Sea salt 800 g").id;
});

beforeEach(async () => {
  vi.restoreAllMocks();
  await resetUserState(ada, ben);
});

it("builds, views, changes, clears and submits a draft over several calls on both protocol versions", async () => {
  for (const version of [modern, legacy]) {
    await resetUserState(ada);
    expect((await callTool(ada, "view_draft", {}, version)).structuredContent).toEqual({
      empty: true,
      submitting: false,
      customer: null,
      items: [],
      total: 0,
    });

    // Build over several calls: customer first, add product, add more of same product + another, then remove one.
    expect((await callTool(ada, "add_to_draft", { customerId: 1 }, version)).structuredContent).toEqual({
      empty: false,
      customerId: 1,
      items: [],
    });
    await callTool(ada, "add_to_draft", { items: [{ productId: oliveId, quantity: 2 }] }, version);
    await callTool(ada, "add_to_draft", { items: [{ productId: oliveId, quantity: 1 }, { productId: saltId, quantity: 4 }] }, version);
    const afterRemove = await callTool(ada, "add_to_draft", { items: [{ productId: saltId, quantity: 0 }] }, version);
    expect(afterRemove.structuredContent).toEqual({
      empty: false,
      customerId: 1,
      items: [{ productId: oliveId, quantity: 3 }],
    });

    // view_draft reads customer/product names and today's price live from Postgres.
    const viewed = (await callTool(ada, "view_draft", {}, version)).structuredContent;
    expect(viewed).toMatchObject({
      empty: false,
      submitting: false,
      customer: { id: 1, name: expect.any(String) },
      items: [{ productId: oliveId, name: "Olive oil 500 ml", quantity: 3, unitPrice: 8.14, lineTotal: 24.42 }],
      total: 24.42,
    });

    // Submit creates the order at today's price and clears the draft.
    const submitted = await callTool(ada, "submit_draft", {}, version);
    expect(submitted.isError).not.toBe(true);
    expect(submitted.structuredContent.order).toMatchObject({
      total: 24.42,
      items: [{ product: "Olive oil 500 ml", quantity: 3, unitPrice: 8.14 }],
    });
    expect((await callTool(ada, "view_draft", {}, version)).structuredContent.empty).toBe(true);
    expect((await callTool(ada, "get_order", { orderId: submitted.structuredContent.order.orderId }, version)).structuredContent.order)
      .toEqual(submitted.structuredContent.order);

    // clear_draft discards a draft and is safe to repeat when empty.
    await callTool(ada, "add_to_draft", { customerId: 1, items: [{ productId: oliveId, quantity: 1 }] }, version);
    expect((await callConfirmedTool(ada, "clear_draft", {}, version)).structuredContent).toEqual({ cleared: true });
    expect((await callConfirmedTool(ada, "clear_draft", {}, version)).structuredContent).toEqual({ cleared: false });
  }

  // Enforces the same limits as create_order: max 20 products, max 10,000 quantity per product.
  await resetUserState(ada);
  expect((await callTool(ada, "add_to_draft", {})).isError).toBe(true);
  await callTool(ada, "add_to_draft", { items: [{ productId: 1, quantity: 6000 }] });
  expect((await callTool(ada, "add_to_draft", { items: [{ productId: 1, quantity: 4001 }] })).isError).toBe(true);
  await callConfirmedTool(ada, "clear_draft");
  const twenty = Array.from({ length: 20 }, (_, i) => ({ productId: i + 1, quantity: 1 }));
  expect((await callTool(ada, "add_to_draft", { items: twenty })).isError).not.toBe(true);
  expect((await callTool(ada, "add_to_draft", { items: [{ productId: 21, quantity: 1 }] })).isError).toBe(true);
});

it("gives exactly one order for two simultaneous submits and for a repeat after the clear step failed", async () => {
  // Part 1: two truly simultaneous submits.
  const beforeSimultaneous = await orderCount(ada.orgId);
  await callTool(ada, "add_to_draft", { customerId: 1, items: [{ productId: oliveId, quantity: 2 }] });

  // Bypass the auth/tenant lookup jitter so both submit_draft calls hit the object and Postgres together.
  const [first, second] = await Promise.all([
    callWithEnv(ada, env, "submit_draft"),
    callWithEnv(ada, env, "submit_draft"),
  ]);
  expect(first.isError).not.toBe(true);
  expect(second.isError).not.toBe(true);
  expect(first.structuredContent.order).toEqual(second.structuredContent.order);
  expect(await orderCount(ada.orgId)).toBe(beforeSimultaneous + 1);
  expect((await callTool(ada, "view_draft")).structuredContent.empty).toBe(true);

  // Part 2: submit saves the order in Postgres, then finishSubmit (the clear step) fails.
  const beforeRetry = await orderCount(ada.orgId);
  await callTool(ada, "add_to_draft", { customerId: 1, items: [{ productId: oliveId, quantity: 3 }] });

  vi.spyOn(console, "error").mockImplementation(() => {});
  const realStub = userStateFor(env, ada);
  const failingClearEnv: Env = {
    ...env,
    USER_STATE: {
      idFromName: (name: string) => env.USER_STATE.idFromName(name),
      get: () => ({
        checkWriteRateLimit: () => realStub.checkWriteRateLimit(),
        beginSubmit: () => realStub.beginSubmit(),
        cancelSubmit: (id: string) => realStub.cancelSubmit(id),
        finishSubmit: async () => { throw new Error("Simulated clear failure"); },
      }),
    } as unknown as Env["USER_STATE"],
  };

  const failedClear = await callWithEnv(ada, failingClearEnv, "submit_draft");
  expect(failedClear.isError).toBe(true);
  expect(failedClear.content[0].text).toContain("submit_draft");
  // The order was already committed in Postgres, and the draft stays locked as submitting.
  expect(await orderCount(ada.orgId)).toBe(beforeRetry + 1);
  expect((await callTool(ada, "view_draft")).structuredContent).toMatchObject({ empty: false, submitting: true });

  // Repeating submit_draft returns the already-saved order without inserting a second one, and clears the draft.
  const retried = await callTool(ada, "submit_draft");
  expect(retried.isError).not.toBe(true);
  expect(await orderCount(ada.orgId)).toBe(beforeRetry + 1);
  expect(retried.structuredContent.order).toMatchObject({ total: 24.42 });
  expect((await callTool(ada, "view_draft")).structuredContent.empty).toBe(true);
});

it("keeps the draft after a failed submit and refuses edits while marked submitting", async () => {
  // Clean failure (unknown product): draft survives and the submitting mark is removed so edits work.
  const before = await orderCount(ada.orgId);
  await callTool(ada, "add_to_draft", { customerId: 1, items: [{ productId: 999, quantity: 1 }] });
  const badProduct = await callTool(ada, "submit_draft");
  expect(badProduct.isError).toBe(true);
  expect(badProduct.content[0].text).toContain("product 999 was not found");
  expect(await orderCount(ada.orgId)).toBe(before);
  expect((await callTool(ada, "view_draft")).structuredContent).toMatchObject({ empty: false, submitting: false });

  // Because the mark was cleared, the user can fix the draft.
  const fixed = await callTool(ada, "add_to_draft", { items: [{ productId: 999, quantity: 0 }, { productId: oliveId, quantity: 1 }] });
  expect(fixed.isError).not.toBe(true);

  // Unclear failure (database connection lost): draft survives and stays marked submitting.
  vi.spyOn(console, "error").mockImplementation(() => {});
  const brokenDb = envWith("postgres://a:b@127.0.0.1:1/x");
  const lostConn = await callWithEnv(ada, brokenDb, "submit_draft");
  expect(lostConn.isError).toBe(true);
  expect((await callTool(ada, "view_draft")).structuredContent).toMatchObject({ empty: false, submitting: true });

  // Adding while marked submitting is refused with a clear message.
  const blockedEdit = await callTool(ada, "add_to_draft", { items: [{ productId: saltId, quantity: 1 }] });
  expect(blockedEdit.isError).toBe(true);
  expect(blockedEdit.content[0].text).toMatch(/submitting|cannot be changed/i);

  // Repeating submit_draft once the database is reachable succeeds and clears the draft.
  const recovered = await callTool(ada, "submit_draft");
  expect(recovered.isError).not.toBe(true);
  expect(await orderCount(ada.orgId)).toBe(before + 1);
  expect((await callTool(ada, "view_draft")).structuredContent.empty).toBe(true);
});

it("enforces 20 writes per minute across simultaneous calls, moves the window on, isolates users and fails closed", async () => {
  let now = Date.now();
  await setClock(ada, () => now);
  await setClock(ben, () => now);

  // 25 truly simultaneous write calls: exactly 20 pass, 5 are refused with a wait time.
  const results = await Promise.all(
    Array.from({ length: 25 }, () => callWithEnv(ada, env, "add_to_draft", { items: [{ productId: oliveId, quantity: 1 }] })),
  );
  const passed = results.filter((r) => !r.isError);
  const refused = results.filter((r) => r.isError);
  expect(passed).toHaveLength(writeRateLimit);
  expect(refused).toHaveLength(5);
  for (const r of refused) {
    expect(r.content[0].text).toMatch(/Try again in 60 seconds/);
  }
  expect((await callTool(ada, "view_draft")).structuredContent.items[0].quantity).toBe(writeRateLimit);

  // Older write tools share the exact same limit, while read-only tools still succeed.
  const olderWrite = await callTool(ada, "update_company_settings", { currency: "EUR" });
  expect(olderWrite.isError).toBe(true);
  expect(olderWrite.content[0].text).toContain("60 seconds");
  expect((await callTool(ada, "list_catalog")).isError).not.toBe(true);

  // A second person is completely unaffected.
  expect((await callTool(ben, "add_to_draft", { items: [{ productId: oliveId, quantity: 1 }] })).isError).not.toBe(true);

  // Halfway through the window: still blocked, now with 30 seconds left, and refused calls did not extend the window.
  now += rateWindowMs / 2;
  const stillBlocked = await callTool(ada, "clear_draft");
  expect(stillBlocked.isError).toBe(true);
  expect(stillBlocked.content[0].text).toContain("30 seconds");

  // Once 60 seconds have passed, the window moves on and writes succeed again.
  now += rateWindowMs / 2;
  expect((await callTool(ada, "clear_draft")).isError).not.toBe(true);

  // Sliding window: 10 writes at t0 and 10 writes at t0+30s fill the window; at t0+60s only the first 10 drop off.
  await resetUserState(ada);
  await setClock(ada, () => now);
  for (let i = 0; i < 10; i++) expect((await callWithEnv(ada, env, "clear_draft")).isError).not.toBe(true);
  now += 30_000;
  for (let i = 0; i < 10; i++) expect((await callWithEnv(ada, env, "clear_draft")).isError).not.toBe(true);
  const full = await callWithEnv(ada, env, "clear_draft");
  expect(full.isError).toBe(true);
  expect(full.content[0].text).toContain("30 seconds");
  now += 30_000;
  for (let i = 0; i < 10; i++) expect((await callWithEnv(ada, env, "clear_draft")).isError).not.toBe(true);
  const partial = await callWithEnv(ada, env, "clear_draft");
  expect(partial.isError).toBe(true);
  expect(partial.content[0].text).toContain("30 seconds");

  // If the Durable Object can't be reached, refuse write calls with a "try again" error.
  vi.spyOn(console, "error").mockImplementation(() => {});
  const unreachableEnv: Env = {
    ...env,
    USER_STATE: {
      idFromName: () => { throw new Error("DO unavailable"); },
      get: () => { throw new Error("DO unavailable"); },
    } as unknown as Env["USER_STATE"],
  };
  const refusedWhenDown = await callWithEnv(ada, unreachableEnv, "create_order", { customerId: 1, items: [{ productId: oliveId, quantity: 1 }] });
  expect(refusedWhenDown.isError).toBe(true);
  expect(refusedWhenDown.content[0].text).toMatch(/try again/i);
});

it("isolates the same user ID across companies and prevents a colleague from reading another's draft", async () => {
  // Same user ID (Ada) connected to two different companies.
  await join(ben.orgId, ada.userId, "member");
  const adaAtBen = await connect("Ada", { browser: ada.browser, orgId: ben.orgId });
  expect(adaAtBen.userId).toBe(ada.userId);
  expect(adaAtBen.orgId).not.toBe(ada.orgId);

  // Colleague (Ben) inside Ada's company.
  await join(ada.orgId, ben.userId, "member");
  const benAtAda = await connect("Ben", { browser: ben.browser, orgId: ada.orgId });
  expect(benAtAda.orgId).toBe(ada.orgId);
  expect(benAtAda.userId).not.toBe(ada.userId);

  await resetUserState(ada, adaAtBen, benAtAda);

  await callTool(ada, "add_to_draft", { customerId: 1, items: [{ productId: oliveId, quantity: 4 }] });

  // Same user ID in another company has a separate object and sees an empty draft.
  expect((await callTool(adaAtBen, "view_draft")).structuredContent.empty).toBe(true);
  await callTool(adaAtBen, "add_to_draft", { customerId: 2, items: [{ productId: saltId, quantity: 7 }] });
  expect((await callTool(ada, "view_draft")).structuredContent).toMatchObject({
    customer: { id: 1 },
    items: [{ productId: oliveId, quantity: 4 }],
  });

  // A colleague in the same company cannot see or clear Ada's draft.
  expect((await callTool(benAtAda, "view_draft")).structuredContent.empty).toBe(true);
  expect((await callConfirmedTool(benAtAda, "clear_draft")).structuredContent).toEqual({ cleared: false });
  expect((await callTool(ada, "view_draft")).structuredContent).toMatchObject({
    customer: { id: 1 },
    items: [{ productId: oliveId, quantity: 4 }],
  });
});

it("expires an untouched draft after 24 hours via alarm and leaves no storage behind", async () => {
  const start = Date.now();
  let now = start;
  const stub = userStateFor(env, ada);
  await setClock(ada, () => now);

  await callTool(ada, "add_to_draft", { customerId: 1, items: [{ productId: oliveId, quantity: 2 }] });
  const initialAlarm = await runInDurableObject(stub, (_, state) => state.storage.getAlarm());
  expect(initialAlarm).toBe(start + draftTtlMs);

  // Alarm firing before 24 hours keeps the draft and reschedules for the remaining time.
  now += draftTtlMs / 2;
  expect(await runDurableObjectAlarm(stub)).toBe(true);
  expect((await callTool(ada, "view_draft")).structuredContent.empty).toBe(false);
  expect(await runInDurableObject(stub, (_, state) => state.storage.getAlarm())).toBe(start + draftTtlMs);

  // Touching the draft resets the 24-hour clock.
  await callTool(ada, "add_to_draft", { items: [{ productId: oliveId, quantity: 1 }] });
  expect(await runInDurableObject(stub, (_, state) => state.storage.getAlarm())).toBe(now + draftTtlMs);

  // After 24 untouched hours, the alarm clears the draft and deletes all object storage.
  now += draftTtlMs;
  expect(await runDurableObjectAlarm(stub)).toBe(true);
  expect((await callTool(ada, "view_draft")).structuredContent.empty).toBe(true);

  const leftover = await runInDurableObject(stub, async (_, state) => {
    const tables = [...state.storage.sql.exec<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'",
    )].map(({ name }) => name);
    const alarm = await state.storage.getAlarm();
    return { tables, alarm };
  });
  expect(leftover).toEqual({ tables: [], alarm: null });
});
