import {
  CancelTaskResultV2Schema,
  CreateTaskResultV2Schema,
  GetTaskResultV2Schema,
  isCreateTaskResultV2,
  isDetailedTaskV2,
  UpdateTaskResultV2Schema,
} from "@modelcontextprotocol/ext-tasks/core/v2";
import type { DetailedTaskV2, GetTaskResultV2 } from "@modelcontextprotocol/ext-tasks/core/v2";
import { introspectWorkflow, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, expect, it } from "vitest";
import { z } from "zod";
import { copyDemo } from "../scripts/copy-demo";
import { companyUsageFor } from "../src/billing/usage";
import { confirmInputKey, reportSummarySchema, reportTopLimit } from "../src/report-workflow";
import { taskPollIntervalMs, tasksExtensionId } from "../src/tasks";
import { userStateFor } from "../src/user-state";
import { callConfirmedTool, callTool, confirmWith, legacy, modern, rpc, tasksCapabilities } from "./mcp-http";
import type { ToolResult } from "./mcp-http";
import { connect } from "./oauth";
import type { Person } from "./oauth";
import { sql, urls } from "./sql";

let ada: Person; // Shared-tier admin.
let ben: Person; // Admin of another company.
let colleague: Person; // Second admin in Ada's company.
let member: Person; // Non-admin member in Ada's company.

const isoTimestamp = z.iso.datetime();
const publishedReportResultSchema = z.strictObject({
  content: z.array(z.strictObject({ type: z.literal("text"), text: z.string() })).min(1),
  structuredContent: z.strictObject({
    runId: z.uuid(),
    year: z.number(),
    toYear: z.number().optional(),
    status: z.literal("published"),
    currentStep: z.literal("published"),
    reason: z.null(),
    approvedBy: z.string(),
    orderCount: z.number().optional(),
    summary: reportSummarySchema,
  }),
  isError: z.literal(false),
});
const errorToolResultSchema = z.strictObject({
  content: z.array(z.strictObject({ type: z.literal("text"), text: z.string().min(1) })).min(1),
  isError: z.literal(true),
});

// Conformance checks from @modelcontextprotocol/ext-tasks/core/v2 plus assertions on our own values.
function expectCreatedTask(value: unknown, expectedStart: { year: number; toYear?: number }) {
  expect(isCreateTaskResultV2(value)).toBe(true);
  const task = CreateTaskResultV2Schema.parse(value);
  expect(task.status).toBe("working");
  expect(z.uuid().safeParse(task.taskId).success).toBe(true);
  expect(isoTimestamp.safeParse(task.createdAt).success).toBe(true);
  expect(isoTimestamp.safeParse(task.lastUpdatedAt).success).toBe(true);
  expect(task.ttlMs).toBeNull();
  expect(task.pollIntervalMs).toBe(taskPollIntervalMs);
  expect(task.statusMessage).toBeTruthy();
  expect(task.content).toEqual(expect.arrayContaining([expect.objectContaining({ type: "text" })]));
  expect(task.structuredContent).toEqual({ runId: task.taskId, ...expectedStart, status: "running" });
  return task;
}

function expectTask<S extends DetailedTaskV2["status"]>(value: unknown, status: S): Extract<GetTaskResultV2, { status: S }> {
  expect(isDetailedTaskV2(value)).toBe(true);
  const task = GetTaskResultV2Schema.parse(value);
  expect(task.status).toBe(status);
  expect(z.uuid().safeParse(task.taskId).success).toBe(true);
  expect(isoTimestamp.safeParse(task.createdAt).success).toBe(true);
  expect(isoTimestamp.safeParse(task.lastUpdatedAt).success).toBe(true);
  expect(task.ttlMs).toBeNull();
  expect(task.statusMessage).toBeTruthy();
  if (status === "working" || status === "input_required") {
    expect(task.pollIntervalMs).toBe(taskPollIntervalMs);
  }
  return task as Extract<GetTaskResultV2, { status: S }>;
}

function expectSizeConfirmationTask(value: unknown) {
  const task = expectTask(value, "input_required");
  const request = task.inputRequests[confirmInputKey];
  expect(request).toBeDefined();
  if (request.method !== "elicitation/create" || request.params.mode === "url") {
    throw new Error("Expected a form elicitation request.");
  }
  expect(request.params.mode).toBe("form");
  expect(request.params.requestedSchema).toMatchObject({
    type: "object",
    properties: { confirm: { type: "boolean" } },
    required: ["confirm"],
  });
  return { task, message: request.params.message };
}

function expectCompletedReport(value: unknown) {
  const task = expectTask(value, "completed");
  return { task, result: publishedReportResultSchema.parse(task.result) };
}

function expectCompletedError(value: unknown) {
  const task = expectTask(value, "completed");
  return { task, result: errorToolResultSchema.parse(task.result) };
}

const join = (orgId: string, userId: string, role: string) => env.AUTH_DB
  .prepare("INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)")
  .bind(crypto.randomUUID(), orgId, userId, role, new Date().toISOString()).run();
const leave = (orgId: string, userId: string) => env.AUTH_DB
  .prepare("DELETE FROM member WHERE organizationId = ? AND userId = ?")
  .bind(orgId, userId).run();

async function resetRateLimit(...people: Person[]) {
  for (const person of people) {
    await runInDurableObject(userStateFor(env, person), (_, state) => {
      const hasTable = [...state.storage.sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'write_calls'")].length > 0;
      if (hasTable) state.storage.sql.exec("DELETE FROM write_calls");
    });
    await runInDurableObject(companyUsageFor(env, person), async (_, state) => {
      await state.storage.deleteAll();
    });
  }
}

async function directSqlSummary(orgId: string, fromYear: number, toYear = fromYear) {
  const from = `${fromYear}-01-01`;
  const to = `${toYear}-12-31`;
  const [totals] = await sql(
    `SELECT count(DISTINCT order_id)::integer AS "totalOrders",
            coalesce(sum(item.quantity), 0)::integer AS "totalUnits",
            coalesce(round(sum(item.quantity * item.unit_price), 2), 0)::float8 AS "totalRevenue"
     FROM order_items AS item JOIN orders USING (org_id, order_id)
     WHERE item.org_id = $1 AND order_date >= $2::date AND order_date <= $3::date`,
    [orgId, from, to],
  );
  const byMonth = await sql(
    `SELECT to_char(order_date, 'YYYY-MM') AS name, count(DISTINCT order_id)::integer AS orders,
            sum(item.quantity)::integer AS units, round(sum(item.quantity * item.unit_price), 2)::float8 AS revenue
     FROM order_items AS item JOIN orders USING (org_id, order_id)
     WHERE item.org_id = $1 AND order_date >= $2::date AND order_date <= $3::date
     GROUP BY 1 ORDER BY 1 ASC LIMIT $4`,
    [orgId, from, to, reportTopLimit],
  );
  const byProduct = await sql(
    `SELECT products.name AS name, count(DISTINCT order_id)::integer AS orders,
            sum(item.quantity)::integer AS units, round(sum(item.quantity * item.unit_price), 2)::float8 AS revenue
     FROM order_items AS item JOIN orders USING (org_id, order_id) JOIN products USING (org_id, product_id)
     WHERE item.org_id = $1 AND order_date >= $2::date AND order_date <= $3::date
     GROUP BY product_id, products.name ORDER BY revenue DESC, name ASC LIMIT $4`,
    [orgId, from, to, reportTopLimit],
  );
  const byCustomer = await sql(
    `SELECT customers.name AS name, count(DISTINCT order_id)::integer AS orders,
            sum(item.quantity)::integer AS units, round(sum(item.quantity * item.unit_price), 2)::float8 AS revenue
     FROM order_items AS item JOIN orders USING (org_id, order_id) JOIN customers USING (org_id, customer_id)
     WHERE item.org_id = $1 AND order_date >= $2::date AND order_date <= $3::date
     GROUP BY customer_id, customers.name ORDER BY revenue DESC, name ASC LIMIT $4`,
    [orgId, from, to, reportTopLimit],
  );
  return {
    year: fromYear,
    ...(toYear > fromYear ? { toYear } : {}),
    totalOrders: Number(totals.totalOrders),
    totalUnits: Number(totals.totalUnits),
    totalRevenue: Number(totals.totalRevenue),
    byMonth,
    byProduct,
    byCustomer,
  };
}

beforeAll(async () => {
  [ada, ben] = [await connect("Ada"), await connect("Ben")];
  const rawColleague = await connect("Colleague");
  const rawMember = await connect("Member");
  await join(ada.orgId, rawColleague.userId, "admin");
  await join(ada.orgId, rawMember.userId, "member");
  colleague = await connect("Colleague", { browser: rawColleague.browser, orgId: ada.orgId });
  member = await connect("Member", { browser: rawMember.browser, orgId: ada.orgId });

  await copyDemo(urls.owner, ada.orgId);
  await copyDemo(urls.owner, ben.orgId);
  // Seed one 2025 order for Ada so a 2025-2026 range spans real orders in both years.
  await sql("INSERT INTO orders (org_id, order_id, customer_id, order_date) VALUES ($1, 9001, 1, '2025-11-15')", [ada.orgId]);
  await sql("INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price) VALUES ($1, 9001, 1, 3, 12.50)", [ada.orgId]);
});

beforeEach(async () => {
  await resetRateLimit(ada, ben, colleague, member);
});

it("follows strict 2026-07-28 task shapes across working, waiting-for-approval, completed, refused and failed reports", async () => {
  // Invalid year inputs fail validation cleanly.
  for (const badArgs of [{}, { year: 2026, fromYear: 2025, toYear: 2026 }, { fromYear: 2026, toYear: 2025 }, { fromYear: 2021, toYear: 2026 }]) {
    const reply = await rpc(member, "tools/call", { name: "generate_sales_report", arguments: badArgs }, modern, 1, tasksCapabilities);
    expect(reply.result.isError, JSON.stringify(badArgs)).toBe(true);
  }

  const expected = await directSqlSummary(ada.orgId, 2026);
  await using workflow = await introspectWorkflow(env.SALES_REPORTS);
  const createdReply = await rpc(member, "tools/call", { name: "generate_sales_report", arguments: { year: 2026 } }, modern, 1, tasksCapabilities);
  const created = expectCreatedTask(createdReply.result, { year: 2026 });
  const { taskId } = created;

  const [instance] = await workflow.get();
  await instance.waitForStepResult({ name: "save-report" });

  // Waiting for approval maps to "working" with a clear statusMessage.
  const waiting = expectTask((await rpc(member, "tasks/get", { taskId }, modern, 2, tasksCapabilities)).result, "working");
  expect(waiting.taskId).toBe(taskId);
  expect(waiting.statusMessage).toMatch(/approve/i);

  // Admin approves -> completed task carries the full CallToolResult with the saved report.
  expect((await callConfirmedTool(ada, "approve_report", { runId: taskId })).isError).not.toBe(true);
  await instance.waitForStatus("complete");

  const done = expectCompletedReport((await rpc(member, "tasks/get", { taskId }, modern, 3, tasksCapabilities)).result);
  expect(done.result.structuredContent.summary).toEqual(expected);
  expect(done.result.structuredContent.approvedBy).toBe(ada.userId);

  // Refused and failed reports both return status "completed" with isError: true (not "failed").
  const refusedId = crypto.randomUUID();
  const failedId = crypto.randomUUID();
  await sql(
    `INSERT INTO reports (org_id, report_id, user_id, year, end_year, status, current_step, reason)
     VALUES ($1, $2, $3, 2026, 2026, 'refused', 'wait-for-approval', 'No admin approved in time.'),
            ($1, $4, $3, 2026, 2026, 'failed', 'read-orders-page-1', 'The report run failed unexpectedly.')`,
    [ada.orgId, refusedId, member.userId, failedId],
  );
  const refusedTask = expectCompletedError((await rpc(member, "tasks/get", { taskId: refusedId }, modern, 4, tasksCapabilities)).result);
  expect(refusedTask.result.content[0].text).toContain("No admin approved");
  const failedTask = expectCompletedError((await rpc(member, "tasks/get", { taskId: failedId }, modern, 5, tasksCapabilities)).result);
  expect(failedTask.result.content[0].text).toContain("failed unexpectedly");
});

it("never returns a task to a non-declaring client and refuses tasks/* with -32021", async () => {
  await using workflow = await introspectWorkflow(env.SALES_REPORTS);
  const noExt = await rpc(ada, "tools/call", { name: "generate_sales_report", arguments: { year: 2026 } }, modern, 1, {});
  expect(isCreateTaskResultV2(noExt.result)).toBe(false);
  expect(noExt.result.taskId).toBeUndefined();
  expect(noExt.result.resultType).toBe("complete");
  expect(noExt.result.structuredContent).toMatchObject({ year: 2026, status: "running" });

  // Declaring only the removed 2025 `tasks` capability must not trigger the extension.
  const legacyCap = await rpc(ada, "tools/call", { name: "generate_sales_report", arguments: { year: 2026 } }, modern, 2, { tasks: {} });
  expect(isCreateTaskResultV2(legacyCap.result)).toBe(false);
  expect(legacyCap.result.taskId).toBeUndefined();
  expect(legacyCap.result.resultType).toBe("complete");
  expect(legacyCap.result.structuredContent).toMatchObject({ year: 2026, status: "running" });

  // Legacy protocol 2025-11-25 never receives a task either.
  const onLegacy = await rpc(ada, "tools/call", { name: "generate_sales_report", arguments: { year: 2026 } }, legacy, 3);
  expect(isCreateTaskResultV2(onLegacy.result)).toBe(false);
  expect(onLegacy.result.taskId).toBeUndefined();
  expect(onLegacy.result.resultType).toBeUndefined();
  expect(onLegacy.result.structuredContent).toMatchObject({ year: 2026, status: "running" });

  const instances = await workflow.get();
  for (const instance of instances) await instance.waitForStepResult({ name: "save-report" });

  const taskId = noExt.result.structuredContent.runId as string;
  for (const [method, params] of [
    ["tasks/get", { taskId }],
    ["tasks/update", { taskId, inputResponses: {} }],
    ["tasks/cancel", { taskId }],
  ] as const) {
    const reply = await rpc(ada, method, params, modern, 4, {}, 400);
    expect(reply.error?.code, method).toBe(-32021);
    expect(reply.error?.data?.requiredCapabilities?.extensions?.[tasksExtensionId], method).toEqual({});
  }
});

// Multi-year generate_sales_report confirms the monthly limit share before creating the task.
function startMultiYearTask(person: Person, args: { fromYear: number; toYear: number }, id = 1) {
  return confirmWith(async (nextArgs) => (await rpc(person, "tools/call", {
    name: "generate_sales_report",
    arguments: nextArgs,
  }, modern, id, tasksCapabilities)).result as ToolResult, args);
}

it("refuses another company and a colleague with the same -32602 not-found error on get, update and cancel", async () => {
  await using workflow = await introspectWorkflow(env.SALES_REPORTS);
  const created = expectCreatedTask(
    await startMultiYearTask(member, { fromYear: 2025, toYear: 2026 }, 1),
    { year: 2025, toYear: 2026 },
  );
  const { taskId } = created;
  const [instance] = await workflow.get();
  await instance.waitForStepResult({ name: "count-orders" });

  const missingId = crypto.randomUUID();
  const requests = [
    ["tasks/get", { taskId }, { taskId: missingId }],
    ["tasks/update", { taskId, inputResponses: { [confirmInputKey]: { action: "accept", content: { confirm: true } } } },
      { taskId: missingId, inputResponses: { [confirmInputKey]: { action: "accept", content: { confirm: true } } } }],
    ["tasks/cancel", { taskId }, { taskId: missingId }],
  ] as const;

  for (const [method, ownedParams, missingParams] of requests) {
    const missing = await rpc(member, method, missingParams, modern, 2, tasksCapabilities);
    const otherCompany = await rpc(ben, method, ownedParams, modern, 3, tasksCapabilities);
    const sameCompanyColleague = await rpc(colleague, method, ownedParams, modern, 4, tasksCapabilities);
    for (const denied of [missing, otherCompany, sameCompanyColleague]) {
      expect(denied.error?.code, method).toBe(-32602);
      expect(denied.error?.message, method).toBe(missing.error?.message);
    }
  }

  // The task itself is untouched and still waiting for the starter's confirmation.
  const { task: untouched } = expectSizeConfirmationTask((await rpc(member, "tasks/get", { taskId }, modern, 5, tasksCapabilities)).result);
  expect(untouched.taskId).toBe(taskId);
});

it("cancels by terminating the Workflow, never publishes afterwards, and never cancels a finished report", async () => {
  await using workflow = await introspectWorkflow(env.SALES_REPORTS);
  const created = expectCreatedTask(
    (await rpc(ada, "tools/call", { name: "generate_sales_report", arguments: { year: 2026 } }, modern, 1, tasksCapabilities)).result,
    { year: 2026 },
  );
  const { taskId } = created;
  const [instance] = await workflow.get();
  await instance.waitForStepResult({ name: "save-report" });

  const cancelReply = await rpc(ada, "tasks/cancel", { taskId }, modern, 2, tasksCapabilities);
  CancelTaskResultV2Schema.parse(cancelReply.result);
  await instance.waitForStatus("terminated");

  const cancelled = expectTask((await rpc(ada, "tasks/get", { taskId }, modern, 3, tasksCapabilities)).result, "cancelled");
  expect(cancelled.statusMessage).toMatch(/cancelled/i);

  // Attempting to approve a cancelled report fails and leaves it cancelled.
  const lateApprove = await callConfirmedTool(ada, "approve_report", { runId: taskId });
  expect(lateApprove.isError).toBe(true);
  expect(lateApprove.content[0].text).toContain("cancelled");
  expect(await sql("SELECT status, approved_by FROM reports WHERE org_id = $1 AND report_id = $2", [ada.orgId, taskId]))
    .toEqual([{ status: "cancelled", approved_by: null }]);

  // Cancelling a finished (published) report leaves it published.
  const publishedId = crypto.randomUUID();
  const summary = await directSqlSummary(ada.orgId, 2026);
  await sql(
    `INSERT INTO reports (org_id, report_id, user_id, year, end_year, status, current_step, result, approved_by)
     VALUES ($1, $2, $3, 2026, 2026, 'published', 'published', $4::jsonb, $3)`,
    [ada.orgId, publishedId, ada.userId, JSON.stringify(summary)],
  );
  CancelTaskResultV2Schema.parse((await rpc(ada, "tasks/cancel", { taskId: publishedId }, modern, 4, tasksCapabilities)).result);
  expectCompletedReport((await rpc(ada, "tasks/get", { taskId: publishedId }, modern, 5, tasksCapabilities)).result);
});

it("handles multi-year confirmation, ignores unknown or already-answered keys, and publishes the multi-year summary", async () => {
  const expected = await directSqlSummary(ada.orgId, 2025, 2026);

  await using workflow = await introspectWorkflow(env.SALES_REPORTS);
  const created = expectCreatedTask(
    await startMultiYearTask(member, { fromYear: 2025, toYear: 2026 }, 1),
    { year: 2025, toYear: 2026 },
  );
  const { taskId } = created;
  const [instance] = await workflow.get();
  await instance.waitForStepResult({ name: "count-orders" });

  const waiting = expectSizeConfirmationTask((await rpc(member, "tasks/get", { taskId }, modern, 2, tasksCapabilities)).result);
  expect(waiting.message).toContain(`${expected.totalOrders} orders`);

  // Unknown key is ignored and changes nothing.
  UpdateTaskResultV2Schema.parse((await rpc(member, "tasks/update", {
    taskId,
    inputResponses: { "unknown-key": { action: "accept", content: { confirm: true } } },
  }, modern, 3, tasksCapabilities)).result);
  expectSizeConfirmationTask((await rpc(member, "tasks/get", { taskId }, modern, 4, tasksCapabilities)).result);

  // Invalid answer for the matching key returns -32602 and changes nothing.
  const badAnswer = await rpc(member, "tasks/update", {
    taskId,
    inputResponses: { [confirmInputKey]: { action: "accept", content: { confirm: "yes" } } },
  }, modern, 5, tasksCapabilities);
  expect(badAnswer.error?.code).toBe(-32602);
  expectSizeConfirmationTask((await rpc(member, "tasks/get", { taskId }, modern, 6, tasksCapabilities)).result);

  // Valid confirmation resumes the Workflow.
  UpdateTaskResultV2Schema.parse((await rpc(member, "tasks/update", {
    taskId,
    inputResponses: { [confirmInputKey]: { action: "accept", content: { confirm: true } } },
  }, modern, 7, tasksCapabilities)).result);

  // Resending the already-answered key (even with decline) is ignored and changes nothing.
  UpdateTaskResultV2Schema.parse((await rpc(member, "tasks/update", {
    taskId,
    inputResponses: { [confirmInputKey]: { action: "decline" } },
  }, modern, 8, tasksCapabilities)).result);

  await instance.waitForStepResult({ name: "save-report" });
  expect((await callConfirmedTool(ada, "approve_report", { runId: taskId })).isError).not.toBe(true);
  await instance.waitForStatus("complete");

  const done = expectCompletedReport((await rpc(member, "tasks/get", { taskId }, modern, 9, tasksCapabilities)).result);
  expect(done.result.structuredContent.toYear).toBe(2026);
  expect(done.result.structuredContent.summary).toEqual(expected);
});

it("cancels a multi-year report on decline, on 1-day timeout, and when the starter is removed while waiting", async () => {
  // 1) Decline via tasks/update.
  {
    await using declineWorkflow = await introspectWorkflow(env.SALES_REPORTS);
    const declined = expectCreatedTask(
      await startMultiYearTask(ada, { fromYear: 2025, toYear: 2026 }, 1),
      { year: 2025, toYear: 2026 },
    );
    const [declineInstance] = await declineWorkflow.get();
    await declineInstance.waitForStepResult({ name: "count-orders" });
    UpdateTaskResultV2Schema.parse((await rpc(ada, "tasks/update", {
      taskId: declined.taskId,
      inputResponses: { [confirmInputKey]: { action: "decline" } },
    }, modern, 2, tasksCapabilities)).result);
    await declineInstance.waitForStatus("complete");
    const declinedTask = expectTask((await rpc(ada, "tasks/get", { taskId: declined.taskId }, modern, 3, tasksCapabilities)).result, "cancelled");
    expect(declinedTask.statusMessage).toMatch(/not confirmed/i);
  }

  // 2) Timeout after 1 day without an answer.
  {
    await using timeoutWorkflow = await introspectWorkflow(env.SALES_REPORTS);
    await timeoutWorkflow.modifyAll(async (m) => {
      await m.forceEventTimeout({ name: "wait-for-confirmation" });
    });
    const timedOut = expectCreatedTask(
      await startMultiYearTask(ada, { fromYear: 2025, toYear: 2026 }, 4),
      { year: 2025, toYear: 2026 },
    );
    const [timeoutInstance] = await timeoutWorkflow.get();
    await timeoutInstance.waitForStatus("complete");
    const timedOutTask = expectTask((await rpc(ada, "tasks/get", { taskId: timedOut.taskId }, modern, 5, tasksCapabilities)).result, "cancelled");
    expect(timedOutTask.statusMessage).toContain("1 day");
  }

  // 3) Starter removed while waiting in input_required -> Workflow re-checks membership and cancels.
  {
    const rawSam = await connect("Sam");
    await join(ada.orgId, rawSam.userId, "member");
    const sam = await connect("Sam", { browser: rawSam.browser, orgId: ada.orgId });

    await using removedWorkflow = await introspectWorkflow(env.SALES_REPORTS);
    const samTask = expectCreatedTask(
      await startMultiYearTask(sam, { fromYear: 2025, toYear: 2026 }, 6),
      { year: 2025, toYear: 2026 },
    );
    const [samInstance] = await removedWorkflow.get();
    await samInstance.waitForStepResult({ name: "count-orders" });

    // Pause while waiting so Sam answers before removal, then the Workflow re-checks membership when resuming.
    const handle = await env.SALES_REPORTS.get(samTask.taskId);
    await handle.pause();
    await samInstance.waitForStatus("paused");

    UpdateTaskResultV2Schema.parse((await rpc(sam, "tasks/update", {
      taskId: samTask.taskId,
      inputResponses: { [confirmInputKey]: { action: "accept", content: { confirm: true } } },
    }, modern, 7, tasksCapabilities)).result);

    await leave(ada.orgId, sam.userId);
    await handle.resume();
    await samInstance.waitForStatus("complete");

    const status = await callTool(ada, "get_report_status", { runId: samTask.taskId });
    expect(status.structuredContent).toMatchObject({
      runId: samTask.taskId,
      status: "cancelled",
      currentStep: "confirm-size",
      summary: null,
    });
    expect(status.structuredContent.reason).toContain("no longer a member");
  }
});

it("supports the fallback confirm_sales_report tool for clients without Tasks", async () => {
  const expected = await directSqlSummary(ada.orgId, 2025, 2026);

  // Confirm path without Tasks extension.
  {
    await using workflow = await introspectWorkflow(env.SALES_REPORTS);
    const started = await callConfirmedTool(member, "generate_sales_report", { fromYear: 2025, toYear: 2026 });
    expect(started.isError).not.toBe(true);
    const { runId } = started.structuredContent;
    expect(started.structuredContent).toEqual({ runId, year: 2025, toYear: 2026, status: "running" });

    const [instance] = await workflow.get();
    await instance.waitForStepResult({ name: "count-orders" });

    const waiting = await callTool(member, "get_report_status", { runId });
    expect(waiting.structuredContent).toMatchObject({
      runId,
      year: 2025,
      toYear: 2026,
      status: "waiting_for_confirmation",
      orderCount: expected.totalOrders,
    });

    // Colleague and another company cannot confirm the starter's report.
    const missingId = crypto.randomUUID();
    const [byMissing, byColleague, byBen] = await Promise.all([
      callTool(member, "confirm_sales_report", { runId: missingId, confirm: true }),
      callTool(colleague, "confirm_sales_report", { runId, confirm: true }),
      callTool(ben, "confirm_sales_report", { runId, confirm: true }),
    ]);
    for (const denied of [byMissing, byColleague, byBen]) expect(denied.isError).toBe(true);
    expect(byColleague.content[0].text.replace(runId, missingId)).toBe(byMissing.content[0].text);
    expect(byBen.content[0].text.replace(runId, missingId)).toBe(byMissing.content[0].text);

    // Starter confirms, duplicate confirmation fails, then admin approves and report publishes.
    const confirmed = await callTool(member, "confirm_sales_report", { runId, confirm: true });
    expect(confirmed.isError).not.toBe(true);
    expect(confirmed.structuredContent).toEqual({ runId, status: "waiting_for_confirmation", confirmed: true });

    const duplicate = await callTool(member, "confirm_sales_report", { runId, confirm: false });
    expect(duplicate.isError).toBe(true);

    await instance.waitForStepResult({ name: "save-report" });
    expect((await callConfirmedTool(ada, "approve_report", { runId })).isError).not.toBe(true);
    await instance.waitForStatus("complete");

    const published = await callTool(member, "get_report_status", { runId });
    expect(published.structuredContent).toMatchObject({ runId, status: "published", summary: expected });
  }

  // Decline path via confirm_sales_report.
  {
    await using declineWorkflow = await introspectWorkflow(env.SALES_REPORTS);
    const started2 = await callConfirmedTool(ada, "generate_sales_report", { fromYear: 2025, toYear: 2026 });
    const runId2 = started2.structuredContent.runId as string;
    const [instance2] = await declineWorkflow.get();
    await instance2.waitForStepResult({ name: "count-orders" });

    const declined = await callTool(ada, "confirm_sales_report", { runId: runId2, confirm: false });
    expect(declined.isError).not.toBe(true);
    await instance2.waitForStatus("complete");

    const cancelled = await callTool(ada, "get_report_status", { runId: runId2 });
    expect(cancelled.structuredContent.status).toBe("cancelled");
    expect(cancelled.structuredContent.summary).toBeNull();
  }
});

it("keeps every month of a five-year report", async () => {
  await sql(`INSERT INTO orders (org_id, order_id, order_date, customer_id)
    SELECT $1, 500000 + month, make_date(2010, 1, 15) + make_interval(months => month), 1 FROM generate_series(0, 59) AS month`, [ada.orgId]);
  await sql(`INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price)
    SELECT $1, 500000 + month, 1, 1, 10 FROM generate_series(0, 59) AS month`, [ada.orgId]);

  await using workflow = await introspectWorkflow(env.SALES_REPORTS);
  const { runId } = (await callConfirmedTool(ada, "generate_sales_report", { fromYear: 2010, toYear: 2014 })).structuredContent;
  const [instance] = await workflow.get();
  await instance.waitForStepResult({ name: "count-orders" });
  expect((await callTool(ada, "confirm_sales_report", { runId, confirm: true })).isError).not.toBe(true);
  await instance.waitForStepResult({ name: "save-report" });

  const { summary } = (await callTool(ada, "get_report_status", { runId })).structuredContent;
  expect(summary.byMonth).toHaveLength(60);
  expect(summary.byMonth.at(-1).name).toBe("2014-12");
  expect(summary.totalRevenue).toBe(600);
});
