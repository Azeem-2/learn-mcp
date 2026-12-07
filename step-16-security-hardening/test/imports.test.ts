import { createMcpHandler } from "agents/mcp/server";
import { createExecutionContext, createMessageBatch, getQueueResult, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, expect, it } from "vitest";
import { copyDemo } from "../scripts/copy-demo";
import { setTier } from "../scripts/set-tier";
import { importDlqName, importQueueName } from "../src/imports";
import type { ImportMessage } from "../src/imports";
import worker from "../src/index";
import { createServer } from "../src/server";
import { resolveTenant } from "../src/tenant";
import { userStateFor } from "../src/user-state";
import { callTool, confirmWith, mcpRequest } from "./mcp-http";
import type { ToolResult } from "./mcp-http";
import { connect } from "./oauth";
import type { Person } from "./oauth";
import { enterpriseUrls, envWith, sql, urls } from "./sql";

let ada: Person; // Shared tier admin.
let ben: Person; // Another shared-tier company.
let eve: Person; // Enterprise tier admin.
let colleague: Person; // Second admin in Ada's company.
let member: Person; // Non-admin in Ada's company.

const header = "customer_id,product_id,quantity,order_date";
const join = (orgId: string, userId: string, role: string) => env.AUTH_DB
  .prepare("INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)")
  .bind(crypto.randomUUID(), orgId, userId, role, new Date().toISOString()).run();
const leave = (orgId: string, userId: string) => env.AUTH_DB
  .prepare("DELETE FROM member WHERE organizationId = ? AND userId = ?")
  .bind(orgId, userId).run();
const setRole = (orgId: string, userId: string, role: string) => env.AUTH_DB
  .prepare("UPDATE member SET role = ? WHERE organizationId = ? AND userId = ?")
  .bind(role, orgId, userId).run();

const orderCount = async (orgId: string, url = urls.admin) =>
  (await sql("SELECT count(*)::integer AS n FROM orders WHERE org_id = $1", [orgId], url))[0].n as number;

async function resetRateLimit(...people: Person[]) {
  for (const person of people) {
    await runInDurableObject(userStateFor(env, person), (_, state) => {
      const hasTable = [...state.storage.sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'write_calls'")].length > 0;
      if (hasTable) state.storage.sql.exec("DELETE FROM write_calls");
    });
  }
}

// Calls bulk_import_orders through the real MCP handler while capturing the exact messages sent to ORDER_IMPORTS.
async function startImport(person: Person, csv: string, options: { failSend?: boolean } = {}) {
  const sent: ImportMessage[] = [];
  const ORDER_IMPORTS = {
    send: async (body: ImportMessage) => {
      if (options.failSend) throw new Error("queue unavailable");
      sent.push(body);
    },
    sendBatch: async (items: Iterable<{ body: ImportMessage }>) => {
      if (options.failSend) throw new Error("queue unavailable");
      for (const item of items) sent.push(item.body);
    },
  } as unknown as Queue<ImportMessage>;
  const tenant = (await resolveTenant(env, person))!;
  const server = () => createServer({ ...env, ORDER_IMPORTS }, tenant);
  const result = await confirmWith(async (args) => {
    const response = await createMcpHandler(server, { route: "/mcp" })
      .fetch(mcpRequest(person, "tools/call", { name: "bulk_import_orders", arguments: args }));
    return (await response.json<{ result: ToolResult }>()).result;
  }, { csv });
  return { result, sent };
}

async function deliver(queueName: string, messages: ImportMessage[], targetEnv: Env = env) {
  const batch = createMessageBatch(queueName, messages.map((body, index) => ({
    id: `msg-${index + 1}`,
    timestamp: new Date(),
    attempts: 1,
    body,
  })));
  const ctx = createExecutionContext();
  await worker.queue(batch, targetEnv);
  return getQueueResult(batch, ctx);
}

beforeAll(async () => {
  [ada, ben, eve] = [await connect("Ada"), await connect("Ben"), await connect("Eve")];
  const rawColleague = await connect("Colleague");
  const rawMember = await connect("Member");
  await join(ada.orgId, rawColleague.userId, "admin");
  await join(ada.orgId, rawMember.userId, "member");
  colleague = await connect("Colleague", { browser: rawColleague.browser, orgId: ada.orgId });
  member = await connect("Member", { browser: rawMember.browser, orgId: ada.orgId });

  await setTier(urls.owner, eve.orgId, "HYPERDRIVE_ENTERPRISE");
  await copyDemo(urls.owner, ada.orgId);
  await copyDemo(urls.owner, ben.orgId);
  await copyDemo(enterpriseUrls.owner, eve.orgId);
});

beforeEach(async () => {
  await resetRateLimit(ada, ben, eve, colleague, member);
});

it("imports good and bad rows end to end through the tool and consumer, and reports final status", async () => {
  const beforeOrders = await orderCount(ada.orgId);
  const csv = [
    `"customer_id","product_id","quantity","order_date"`,
    "",
    `1,1,5,2026-11-01`,
    `"2","3","10","2026-11-02"`,
    `999,2,3,2026-11-03`, // Missing customer.
    `3,999,4,2026-11-04`, // Missing product: must roll back its order row via savepoint.
    `4,5,0,2026-11-05`, // Bad quantity.
    `5,6,2,2026-02-30`, // Invalid calendar date.
    `6,7,3`, // Missing column.
    `  `,
    `7,8,6,2026-11-08`,
  ].join("\r\n");

  const { result, sent } = await startImport(ada, csv);
  expect(result.isError).not.toBe(true);
  const { importId, totalRows, batches, status } = result.structuredContent;
  expect({ totalRows, batches, status }).toEqual({ totalRows: 8, batches: 1, status: "running" });
  expect(sent).toHaveLength(1);
  expect(sent[0].envelope).toMatchObject({ orgId: ada.orgId, userId: ada.userId });

  const beforeRun = (await callTool(ada, "get_import_status", { importId })).structuredContent;
  expect(beforeRun).toMatchObject({ status: "running", finished: false, totalRows: 8, doneRows: 0, failedRows: 0 });

  const queueResult = await deliver(importQueueName, sent);
  expect(queueResult.explicitAcks).toEqual(["msg-1"]);
  expect(queueResult.retryMessages).toEqual([]);

  const afterRun = (await callTool(ada, "get_import_status", { importId })).structuredContent;
  expect(afterRun).toMatchObject({
    importId,
    status: "finished",
    finished: true,
    totalRows: 8,
    doneRows: 3,
    failedRows: 5,
    reason: null,
    moreFailures: 0,
  });
  expect(afterRun.failures.map(({ rowNumber }: { rowNumber: number }) => rowNumber)).toEqual([3, 4, 5, 6, 7]);
  expect(afterRun.failures[0].reason).toContain("customer 999");
  expect(afterRun.failures[1].reason).toContain("product 999");
  expect(afterRun.failures[2].reason).toContain("quantity");
  expect(afterRun.failures[3].reason).toContain("order_date");
  expect(afterRun.failures[4].reason).toContain("Expected 4 columns");

  // Exactly 3 orders added (no orphan row for the missing-product failure), with their CSV dates kept.
  expect(await orderCount(ada.orgId)).toBe(beforeOrders + 3);
  const importedDates = await sql(
    `SELECT orders.order_date::text AS d FROM import_rows JOIN orders USING (org_id, order_id)
     WHERE import_rows.org_id = $1 AND import_rows.import_id = $2 ORDER BY row_number`,
    [ada.orgId, importId],
  );
  expect(importedDates.map(({ d }) => d)).toEqual(["2026-11-01", "2026-11-02", "2026-11-08"]);
});

it("splits into batches of 50 rows and caps failure reasons at 10", async () => {
  const rows = Array.from({ length: 62 }, (_, index) =>
    index < 12 ? `1,1,0,2026-11-01` : `1,1,1,2026-11-01`);
  const { result, sent } = await startImport(ada, [header, ...rows].join("\n"));
  expect(result.structuredContent).toMatchObject({ totalRows: 62, batches: 2 });
  expect(sent.map((message) => message.rows.length)).toEqual([50, 12]);

  const queueResult = await deliver(importQueueName, sent);
  expect(queueResult.explicitAcks).toEqual(["msg-1", "msg-2"]);
  expect(queueResult.retryMessages).toEqual([]);

  const status = (await callTool(ada, "get_import_status", { importId: result.structuredContent.importId })).structuredContent;
  expect(status).toMatchObject({ finished: true, doneRows: 50, failedRows: 12, moreFailures: 2 });
  expect(status.failures).toHaveLength(10);
});

it("creates no second order when the same message is delivered twice", async () => {
  const beforeOrders = await orderCount(ada.orgId);
  const rows = Array.from({ length: 55 }, () => "1,1,2,2026-11-15");
  const { result, sent } = await startImport(ada, [header, ...rows].join("\n"));
  const { importId } = result.structuredContent;
  expect(sent).toHaveLength(2);

  // Redeliver batch 1 while the import is still running, then redeliver batch 2 after it finishes.
  await deliver(importQueueName, [sent[0]]);
  await deliver(importQueueName, [sent[0]]);
  expect(await orderCount(ada.orgId)).toBe(beforeOrders + 50);

  await deliver(importQueueName, [sent[1]]);
  await deliver(importQueueName, [sent[1]]);
  expect(await orderCount(ada.orgId)).toBe(beforeOrders + 55);

  const status = (await callTool(ada, "get_import_status", { importId })).structuredContent;
  expect(status).toMatchObject({ status: "finished", finished: true, totalRows: 55, doneRows: 55, failedRows: 0 });
});

it("refuses remaining batches when the starter is removed or demoted after the first batch", async () => {
  const rawDan = await connect("Dan");
  await join(ada.orgId, rawDan.userId, "admin");
  const dan = await connect("Dan", { browser: rawDan.browser, orgId: ada.orgId });

  // 1) Demoted after batch 1.
  const rows = Array.from({ length: 55 }, () => "2,2,1,2026-11-16");
  const demoteRun = await startImport(dan, [header, ...rows].join("\n"));
  const demoteId = demoteRun.result.structuredContent.importId;
  const beforeDemote = await orderCount(ada.orgId);

  await deliver(importQueueName, [demoteRun.sent[0]]);
  expect(await orderCount(ada.orgId)).toBe(beforeDemote + 50);

  await setRole(ada.orgId, dan.userId, "member");
  const demoteBatch2 = await deliver(importQueueName, [demoteRun.sent[1]]);
  expect(demoteBatch2.explicitAcks).toEqual(["msg-1"]);
  expect(demoteBatch2.retryMessages).toEqual([]);
  expect(await orderCount(ada.orgId)).toBe(beforeDemote + 50);

  const demoteStatus = (await callTool(dan, "get_import_status", { importId: demoteId })).structuredContent;
  expect(demoteStatus).toMatchObject({ status: "refused", finished: true, doneRows: 50, failedRows: 0 });
  expect(demoteStatus.reason).toContain("no longer a company admin");

  // 2) Removed after batch 1.
  await setRole(ada.orgId, dan.userId, "admin");
  await resetRateLimit(dan);
  const removeRun = await startImport(dan, [header, ...rows].join("\n"));
  const removeId = removeRun.result.structuredContent.importId;
  const beforeRemove = await orderCount(ada.orgId);

  await deliver(importQueueName, [removeRun.sent[0]]);
  expect(await orderCount(ada.orgId)).toBe(beforeRemove + 50);

  await leave(ada.orgId, dan.userId);
  const removeBatch2 = await deliver(importQueueName, [removeRun.sent[1]]);
  expect(removeBatch2.explicitAcks).toEqual(["msg-1"]);
  expect(removeBatch2.retryMessages).toEqual([]);
  expect(await orderCount(ada.orgId)).toBe(beforeRemove + 50);

  const [saved] = await sql("SELECT status, reason FROM imports WHERE org_id = $1 AND import_id = $2", [ada.orgId, removeId]);
  expect(saved.status).toBe("refused");
  expect(saved.reason).toContain("no longer a member");
});

it("writes nothing when a message envelope names another company or another company's import", async () => {
  const { result, sent } = await startImport(ada, `${header}\n1,1,1,2026-11-18`);
  const { importId } = result.structuredContent;
  const adaBefore = await orderCount(ada.orgId);
  const benBefore = await orderCount(ben.orgId);

  const forged: ImportMessage[] = [
    // Ben's envelope pointing at Ada's import.
    { ...sent[0], envelope: { orgId: ben.orgId, userId: ben.userId, requestId: crypto.randomUUID() } },
    // Ada's user paired with Ben's company.
    { ...sent[0], envelope: { orgId: ben.orgId, userId: ada.userId, requestId: crypto.randomUUID() } },
    // Ben's user paired with Ada's company (must not even mark Ada's import refused).
    { ...sent[0], envelope: { orgId: ada.orgId, userId: ben.userId, requestId: crypto.randomUUID() } },
  ];

  const queueResult = await deliver(importQueueName, forged);
  expect(queueResult.explicitAcks).toEqual(["msg-1", "msg-2", "msg-3"]);
  expect(queueResult.retryMessages).toEqual([]);
  expect(await orderCount(ada.orgId)).toBe(adaBefore);
  expect(await orderCount(ben.orgId)).toBe(benBefore);

  const status = (await callTool(ada, "get_import_status", { importId })).structuredContent;
  expect(status).toMatchObject({ status: "running", finished: false, doneRows: 0, failedRows: 0 });
});

it("retries on a database error, does not retry a bad row, and finishes via the dead-letter queue without overwriting imported rows", async () => {
  const rows = [
    "1,1,0,2026-11-19", // Bad row in batch 1: recorded as failed, not retried.
    ...Array.from({ length: 49 }, () => "1,1,1,2026-11-19"),
    ...Array.from({ length: 5 }, () => "2,2,1,2026-11-19"),
  ];
  const { result, sent } = await startImport(ada, [header, ...rows].join("\n"));
  const { importId } = result.structuredContent;
  expect(sent).toHaveLength(2);

  // Batch 1 succeeds (49 done, 1 failed) with no retry.
  const first = await deliver(importQueueName, [sent[0]]);
  expect(first.explicitAcks).toEqual(["msg-1"]);
  expect(first.retryMessages).toEqual([]);

  // Batch 2 hits a broken database and must retry.
  const failed = await deliver(importQueueName, [sent[1]], envWith("postgres://a:b@127.0.0.1:1/x"));
  expect(failed.explicitAcks).toEqual([]);
  expect(failed.retryMessages.map(({ msgId }) => msgId)).toEqual(["msg-1"]);

  // Deliver BOTH batch 1 (already imported) and batch 2 to the dead-letter queue.
  // Batch 1's rows must stay as they were; batch 2's rows become failed so the import finishes.
  const dlq = await deliver(importDlqName, [sent[0], sent[1]]);
  expect(dlq.explicitAcks).toEqual(["msg-1", "msg-2"]);
  expect(dlq.retryMessages).toEqual([]);

  const status = (await callTool(ada, "get_import_status", { importId })).structuredContent;
  expect(status).toMatchObject({ status: "finished", finished: true, totalRows: 55, doneRows: 49, failedRows: 6 });
  expect(status.failures.map(({ rowNumber }: { rowNumber: number }) => rowNumber)).toEqual([1, 51, 52, 53, 54, 55]);
});

it("marks the import failed with a reason if sending to the queue fails", async () => {
  const { result } = await startImport(ada, `${header}\n1,1,1,2026-11-20`, { failSend: true });
  expect(result.isError).toBe(true);

  const [latest] = await sql(
    "SELECT import_id, status, reason FROM imports WHERE org_id = $1 AND user_id = $2 ORDER BY created_at DESC LIMIT 1",
    [ada.orgId, ada.userId],
  );
  expect(latest.status).toBe("failed");
  expect(latest.reason).toContain("queue");

  const status = (await callTool(ada, "get_import_status", { importId: latest.import_id })).structuredContent;
  expect(status).toMatchObject({ status: "failed", finished: true, doneRows: 0, failedRows: 0 });
  expect(status.reason).toContain("queue");
});

it("hides import status from another company and from a colleague, with the same not-found message", async () => {
  const { result } = await startImport(ada, `${header}\n1,1,1,2026-11-21`);
  const { importId } = result.structuredContent;
  const missingId = crypto.randomUUID();

  const [fromOtherCompany, fromColleague, missing] = await Promise.all([
    callTool(ben, "get_import_status", { importId }),
    callTool(colleague, "get_import_status", { importId }),
    callTool(ada, "get_import_status", { importId: missingId }),
  ]);
  for (const reply of [fromOtherCompany, fromColleague, missing]) expect(reply.isError).toBe(true);
  expect(fromOtherCompany.content[0].text.replace(importId, missingId)).toBe(missing.content[0].text);
  expect(fromColleague.content[0].text.replace(importId, missingId)).toBe(missing.content[0].text);
});

it("enforces admin-only access, empty file, header, size and row limits", async () => {
  const beforeImports = (await sql("SELECT count(*)::integer AS n FROM imports WHERE org_id = $1", [ada.orgId]))[0].n;

  const nonAdmin = await callTool(member, "bulk_import_orders", { csv: `${header}\n1,1,1,2026-11-22` });
  expect(nonAdmin.isError).toBe(true);
  expect(nonAdmin.content[0].text).toContain("403 Forbidden");

  const tooManyRows = [header, ...Array.from({ length: 501 }, () => "1,1,1,2026-11-22")].join("\n");
  const tooLarge = `${header}\n${"1,1,1,2026-11-22\n".repeat(3_000)}`;
  expect(tooLarge.length).toBeGreaterThan(50_000);

  for (const [csv, expected] of [
    ["", "empty"],
    ["   \r\n\t\n", "empty"],
    [`${header}\r\n`, "no order rows"],
    [`customer_id,product_id,qty,order_date\n1,1,1,2026-11-22`, "Wrong CSV header"],
    [`customer_id,product_id,quantity,order_date,extra\n1,1,1,2026-11-22,x`, "Wrong CSV header"],
    [`${header}\n"1,1,1,2026-11-22`, "unclosed quote"],
    [tooManyRows, "500"],
    [tooLarge, "50,000"],
  ] as const) {
    const reply = await callTool(ada, "bulk_import_orders", { csv });
    expect(reply.isError, expected).toBe(true);
    expect(reply.content[0].text, expected).toContain(expected);
  }

  const afterImports = (await sql("SELECT count(*)::integer AS n FROM imports WHERE org_id = $1", [ada.orgId]))[0].n;
  expect(afterImports).toBe(beforeImports);
});

it("routes an enterprise company's import to its own database", async () => {
  const sharedBefore = await orderCount(eve.orgId, urls.admin);
  const enterpriseBefore = await orderCount(eve.orgId, enterpriseUrls.admin);
  const { result, sent } = await startImport(eve, `${header}\n1,1,3,2026-11-23`);
  const { importId } = result.structuredContent;

  const queueResult = await deliver(importQueueName, sent);
  expect(queueResult.explicitAcks).toEqual(["msg-1"]);
  expect(await orderCount(eve.orgId, urls.admin)).toBe(sharedBefore);
  expect(await orderCount(eve.orgId, enterpriseUrls.admin)).toBe(enterpriseBefore + 1);

  const status = (await callTool(eve, "get_import_status", { importId })).structuredContent;
  expect(status).toMatchObject({ status: "finished", finished: true, doneRows: 1, failedRows: 0 });
});
