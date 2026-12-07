import { createMcpHandler } from "agents/mcp/server";
import { introspectWorkflow, introspectWorkflowInstance, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, expect, it } from "vitest";
import { copyDemo } from "../scripts/copy-demo";
import { setTier } from "../scripts/set-tier";
import { reportPageSize, reportTopLimit } from "../src/report-workflow";
import { createServer } from "../src/server";
import { resolveTenant } from "../src/tenant";
import { userStateFor } from "../src/user-state";
import { callConfirmedTool, callTool, mcpRequest } from "./mcp-http";
import type { ToolResult } from "./mcp-http";
import { connect } from "./oauth";
import type { Person } from "./oauth";
import { enterpriseUrls, sql, urls } from "./sql";

let ada: Person; // Shared-tier admin.
let ben: Person; // Admin of another shared-tier company.
let eve: Person; // Enterprise-tier admin in her own database.
let colleague: Person; // Second admin in Ada's company.
let member: Person; // Non-admin member in Ada's company.

const join = (orgId: string, userId: string, role: string) => env.AUTH_DB
  .prepare("INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)")
  .bind(crypto.randomUUID(), orgId, userId, role, new Date().toISOString()).run();
const leave = (orgId: string, userId: string) => env.AUTH_DB
  .prepare("DELETE FROM member WHERE organizationId = ? AND userId = ?")
  .bind(orgId, userId).run();
const setRole = (orgId: string, userId: string, role: string) => env.AUTH_DB
  .prepare("UPDATE member SET role = ? WHERE organizationId = ? AND userId = ?")
  .bind(role, orgId, userId).run();

async function resetRateLimit(...people: Person[]) {
  for (const person of people) {
    await runInDurableObject(userStateFor(env, person), (_, state) => {
      const hasTable = [...state.storage.sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'write_calls'")].length > 0;
      if (hasTable) state.storage.sql.exec("DELETE FROM write_calls");
    });
  }
}

async function directSqlSummary(orgId: string, year: number, url = urls.admin) {
  const from = `${year}-01-01`;
  const to = `${year}-12-31`;
  const [totals] = await sql(
    `SELECT count(DISTINCT order_id)::integer AS "totalOrders",
            coalesce(sum(item.quantity), 0)::integer AS "totalUnits",
            coalesce(round(sum(item.quantity * item.unit_price), 2), 0)::float8 AS "totalRevenue"
     FROM order_items AS item
     JOIN orders USING (org_id, order_id)
     WHERE item.org_id = $1 AND order_date >= $2::date AND order_date <= $3::date`,
    [orgId, from, to],
    url,
  );
  const byMonth = await sql(
    `SELECT to_char(order_date, 'YYYY-MM') AS name,
            count(DISTINCT order_id)::integer AS orders,
            sum(item.quantity)::integer AS units,
            round(sum(item.quantity * item.unit_price), 2)::float8 AS revenue
     FROM order_items AS item
     JOIN orders USING (org_id, order_id)
     WHERE item.org_id = $1 AND order_date >= $2::date AND order_date <= $3::date
     GROUP BY 1 ORDER BY 1 ASC LIMIT $4`,
    [orgId, from, to, reportTopLimit],
    url,
  );
  const byProduct = await sql(
    `SELECT products.name AS name,
            count(DISTINCT order_id)::integer AS orders,
            sum(item.quantity)::integer AS units,
            round(sum(item.quantity * item.unit_price), 2)::float8 AS revenue
     FROM order_items AS item
     JOIN orders USING (org_id, order_id)
     JOIN products USING (org_id, product_id)
     WHERE item.org_id = $1 AND order_date >= $2::date AND order_date <= $3::date
     GROUP BY product_id, products.name ORDER BY revenue DESC, name ASC LIMIT $4`,
    [orgId, from, to, reportTopLimit],
    url,
  );
  const byCustomer = await sql(
    `SELECT customers.name AS name,
            count(DISTINCT order_id)::integer AS orders,
            sum(item.quantity)::integer AS units,
            round(sum(item.quantity * item.unit_price), 2)::float8 AS revenue
     FROM order_items AS item
     JOIN orders USING (org_id, order_id)
     JOIN customers USING (org_id, customer_id)
     WHERE item.org_id = $1 AND order_date >= $2::date AND order_date <= $3::date
     GROUP BY customer_id, customers.name ORDER BY revenue DESC, name ASC LIMIT $4`,
    [orgId, from, to, reportTopLimit],
    url,
  );
  return {
    year,
    totalOrders: Number(totals.totalOrders),
    totalUnits: Number(totals.totalUnits),
    totalRevenue: Number(totals.totalRevenue),
    byMonth,
    byProduct,
    byCustomer,
  };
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

it("runs a multi-page report matching direct SQL, publishes on approval, and rejects a second approval", async () => {
  const expected = await directSqlSummary(ada.orgId, 2026);
  // Confirm the demo year spans more than one Workflow page.
  expect(expected.totalOrders).toBeGreaterThan(reportPageSize);

  await using workflow = await introspectWorkflow(env.SALES_REPORTS);
  await workflow.modifyAll(async (m) => {
    await m.disableRetryDelays();
  });
  const started = await callTool(member, "start_sales_report", { year: 2026 });
  expect(started.isError).not.toBe(true);
  const { runId, year, status } = started.structuredContent;
  expect({ year, status }).toEqual({ year: 2026, status: "running" });

  const [instance] = await workflow.get();
  const page1 = await instance.waitForStepResult({ name: "read-orders-page-1" });
  expect(page1).toMatchObject({ hasMore: true });
  await instance.waitForStepResult({ name: "read-orders-page-2" });
  await instance.waitForStepResult({ name: "save-report" });

  // Anyone in the company may see the waiting report and its saved summary.
  for (const viewer of [member, ada]) {
    const waiting = await callTool(viewer, "get_report_status", { runId });
    expect(waiting.isError).not.toBe(true);
    expect(waiting.structuredContent).toEqual({
      runId,
      year: 2026,
      status: "waiting_for_approval",
      currentStep: "wait-for-approval",
      reason: null,
      approvedBy: null,
      summary: expected,
    });
  }

  const approved = await callConfirmedTool(ada, "approve_report", { runId });
  expect(approved.isError).not.toBe(true);
  expect(approved.structuredContent).toEqual({ runId, status: "waiting_for_approval", approved: true });

  await instance.waitForStatus("complete");

  const published = await callTool(member, "get_report_status", { runId });
  expect(published.isError).not.toBe(true);
  expect(published.structuredContent).toEqual({
    runId,
    year: 2026,
    status: "published",
    currentStep: "published",
    reason: null,
    approvedBy: ada.userId,
    summary: expected,
  });

  // Approving twice gives a clear message and changes nothing.
  for (const admin of [ada, colleague]) {
    const second = await callConfirmedTool(admin, "approve_report", { runId });
    expect(second.isError).toBe(true);
    expect(second.content[0].text).toContain("already published");
  }
  const [saved] = await sql("SELECT status, approved_by FROM reports WHERE org_id = $1 AND report_id = $2", [ada.orgId, runId]);
  expect(saved).toEqual({ status: "published", approved_by: ada.userId });
});

it("refuses the report when approval times out after 7 days", async () => {
  await using workflow = await introspectWorkflow(env.SALES_REPORTS);
  await workflow.modifyAll(async (m) => {
    await m.forceEventTimeout({ name: "wait-for-approval" });
  });

  const started = await callTool(ada, "start_sales_report", { year: 2026 });
  const { runId } = started.structuredContent;
  const [instance] = await workflow.get();
  await instance.waitForStatus("complete");

  const status = await callTool(ada, "get_report_status", { runId });
  expect(status.isError).not.toBe(true);
  expect(status.structuredContent).toMatchObject({
    runId,
    status: "refused",
    approvedBy: null,
  });
  expect(status.structuredContent.reason).toContain("7 days");
  expect(status.structuredContent.summary).not.toBeNull();

  // Approving a refused run gives a clear message and changes nothing.
  const late = await callConfirmedTool(ada, "approve_report", { runId });
  expect(late.isError).toBe(true);
  expect(late.content[0].text).toContain("refused");
  const [saved] = await sql("SELECT status, approved_by FROM reports WHERE org_id = $1 AND report_id = $2", [ada.orgId, runId]);
  expect(saved).toEqual({ status: "refused", approved_by: null });
});

it("refuses to publish when the approver is demoted between approval and publish", async () => {
  const rawDan = await connect("Dan");
  await join(ada.orgId, rawDan.userId, "admin");
  const dan = await connect("Dan", { browser: rawDan.browser, orgId: ada.orgId });

  await using workflow = await introspectWorkflow(env.SALES_REPORTS);
  const started = await callTool(ada, "start_sales_report", { year: 2026 });
  const { runId } = started.structuredContent;
  const [instance] = await workflow.get();
  await instance.waitForStepResult({ name: "save-report" });

  // Pause the waiting instance so Dan approves as an admin, is demoted before publish runs,
  // and publish sees Dan's new role when resumed.
  const handle = await env.SALES_REPORTS.get(runId);
  await handle.pause();
  await instance.waitForStatus("paused");

  const approved = await callConfirmedTool(dan, "approve_report", { runId });
  expect(approved.isError).not.toBe(true);

  await setRole(ada.orgId, dan.userId, "member");
  await handle.resume();
  await instance.waitForStatus("complete");

  const status = await callTool(ada, "get_report_status", { runId });
  expect(status.structuredContent).toMatchObject({
    runId,
    status: "refused",
    currentStep: "publish",
    approvedBy: null,
  });
  expect(status.structuredContent.reason).toContain("no longer a company admin");
});

it("refuses the run when the starter is removed during the run", async () => {
  const rawSam = await connect("Sam");
  await join(ada.orgId, rawSam.userId, "member");
  const sam = await connect("Sam", { browser: rawSam.browser, orgId: ada.orgId });

  // 1) Starter removed while waiting for approval: publish re-checks and refuses.
  await using waitingWorkflow = await introspectWorkflow(env.SALES_REPORTS);
  const started = await callTool(sam, "start_sales_report", { year: 2026 });
  const { runId } = started.structuredContent;
  const [waitingInstance] = await waitingWorkflow.get();
  await waitingInstance.waitForStepResult({ name: "save-report" });

  await leave(ada.orgId, sam.userId);

  const approved = await callConfirmedTool(ada, "approve_report", { runId });
  expect(approved.isError).not.toBe(true);
  await waitingInstance.waitForStatus("complete");

  const afterPublishCheck = await callTool(ada, "get_report_status", { runId });
  expect(afterPublishCheck.structuredContent).toMatchObject({
    runId,
    status: "refused",
    currentStep: "publish",
    approvedBy: null,
  });
  expect(afterPublishCheck.structuredContent.reason).toContain("no longer a member");

  // 2) Starter removed before reading orders: read-orders-page-1 refuses before querying sales.
  const earlyRunId = crypto.randomUUID();
  await sql(
    `INSERT INTO reports (org_id, report_id, user_id, year, status, current_step)
     VALUES ($1, $2, $3, 2026, 'running', 'starting')`,
    [ada.orgId, earlyRunId, sam.userId],
  );
  await using earlyInstance = await introspectWorkflowInstance(env.SALES_REPORTS, earlyRunId);
  await env.SALES_REPORTS.create({
    id: earlyRunId,
    params: {
      envelope: { orgId: ada.orgId, userId: sam.userId, requestId: crypto.randomUUID() },
      reportId: earlyRunId,
      year: 2026,
    },
  });
  await earlyInstance.waitForStatus("complete");

  const afterReadCheck = await callTool(ada, "get_report_status", { runId: earlyRunId });
  expect(afterReadCheck.structuredContent).toMatchObject({
    runId: earlyRunId,
    status: "refused",
    currentStep: "read-orders-page-1",
    summary: null,
  });
  expect(afterReadCheck.structuredContent.reason).toContain("no longer a member");
});

it("retries a step that fails once and keeps the totals identical to direct SQL", async () => {
  const expected = await directSqlSummary(ada.orgId, 2026);

  await using workflow = await introspectWorkflow(env.SALES_REPORTS);
  await workflow.modifyAll(async (m) => {
    await m.disableRetryDelays();
    await m.mockStepError({ name: "read-orders-page-2" }, new Error("temporary database error"), 1);
  });

  const started = await callTool(ada, "start_sales_report", { year: 2026 });
  const { runId } = started.structuredContent;
  const [instance] = await workflow.get();
  await instance.waitForStepResult({ name: "save-report" });

  const waiting = await callTool(ada, "get_report_status", { runId });
  expect(waiting.structuredContent.summary).toEqual(expected);

  await callConfirmedTool(ada, "approve_report", { runId });
  await instance.waitForStatus("complete");

  const published = await callTool(ada, "get_report_status", { runId });
  expect(published.structuredContent.status).toBe("published");
  expect(published.structuredContent.summary).toEqual(expected);
});

it("marks the report failed on an unexpected Workflow failure or when creating the Workflow fails", async () => {
  // 1) Unexpected failure inside a Workflow step after retries run out.
  await using workflow = await introspectWorkflow(env.SALES_REPORTS);
  await workflow.modifyAll(async (m) => {
    await m.disableRetryDelays();
    await m.mockStepError({ name: "read-orders-page-1" }, new Error("database crashed"));
  });

  const started = await callTool(ada, "start_sales_report", { year: 2026 });
  const { runId } = started.structuredContent;
  const [instance] = await workflow.get();
  await instance.waitForStatus("errored");

  const failed = await callTool(ada, "get_report_status", { runId });
  expect(failed.structuredContent).toMatchObject({
    runId,
    status: "failed",
    summary: null,
  });
  expect(failed.structuredContent.reason).toBeTruthy();

  // Approving a failed run gives a clear message and changes nothing.
  const approveFailed = await callConfirmedTool(ada, "approve_report", { runId });
  expect(approveFailed.isError).toBe(true);
  expect(approveFailed.content[0].text).toContain("failed");

  // 2) Creating the Workflow fails after saving the report row.
  const brokenWorkflow = {
    create: async () => { throw new Error("workflow unavailable"); },
    get: async () => { throw new Error("workflow unavailable"); },
  } as unknown as Env["SALES_REPORTS"];
  const tenant = (await resolveTenant(env, ada))!;
  const server = () => createServer({ ...env, SALES_REPORTS: brokenWorkflow }, tenant);
  const response = await createMcpHandler(server, { route: "/mcp" })
    .fetch(mcpRequest(ada, "tools/call", { name: "start_sales_report", arguments: { year: 2026 } }));
  const brokenReply = (await response.json<{ result: ToolResult }>()).result;
  expect(brokenReply.isError).toBe(true);

  const [latest] = await sql(
    `SELECT report_id, status, reason FROM reports
     WHERE org_id = $1 AND user_id = $2 ORDER BY created_at DESC LIMIT 1`,
    [ada.orgId, ada.userId],
  );
  expect(latest.status).toBe("failed");
  expect(latest.reason).toContain("workflow");
});

it("hides runs from other companies, blocks non-admins from approving, and rejects invalid approval states", async () => {
  await using workflow = await introspectWorkflow(env.SALES_REPORTS);
  const started = await callTool(ada, "start_sales_report", { year: 2026 });
  const { runId } = started.structuredContent;
  const [instance] = await workflow.get();
  await instance.waitForStepResult({ name: "save-report" });

  // Another company gets the exact same not-found message as a missing run ID.
  const missingId = crypto.randomUUID();
  const [otherStatus, missingStatus] = await Promise.all([
    callTool(ben, "get_report_status", { runId }),
    callTool(ada, "get_report_status", { runId: missingId }),
  ]);
  expect(otherStatus.isError).toBe(true);
  expect(missingStatus.isError).toBe(true);
  expect(otherStatus.content[0].text.replace(runId, missingId)).toBe(missingStatus.content[0].text);

  const [otherApprove, missingApprove] = await Promise.all([
    callConfirmedTool(ben, "approve_report", { runId }),
    callConfirmedTool(ada, "approve_report", { runId: missingId }),
  ]);
  expect(otherApprove.isError).toBe(true);
  expect(missingApprove.isError).toBe(true);
  expect(otherApprove.content[0].text.replace(runId, missingId)).toBe(missingApprove.content[0].text);

  // A member in the same company cannot approve, and nothing changes.
  const memberApprove = await callTool(member, "approve_report", { runId });
  expect(memberApprove.isError).toBe(true);
  expect(memberApprove.content[0].text).toContain("403 Forbidden");
  const [stillWaiting] = await sql("SELECT status, approved_by FROM reports WHERE org_id = $1 AND report_id = $2", [ada.orgId, runId]);
  expect(stillWaiting).toEqual({ status: "waiting_for_approval", approved_by: null });

  // Approving a run that is still running (not yet waiting) gives a clear message and changes nothing.
  const runningId = crypto.randomUUID();
  await sql(
    `INSERT INTO reports (org_id, report_id, user_id, year, status, current_step)
     VALUES ($1, $2, $3, 2026, 'running', 'read-orders-page-1')`,
    [ada.orgId, runningId, ada.userId],
  );
  const earlyApprove = await callConfirmedTool(ada, "approve_report", { runId: runningId });
  expect(earlyApprove.isError).toBe(true);
  expect(earlyApprove.content[0].text).toContain("not ready for approval");
  const [stillRunning] = await sql("SELECT status, approved_by FROM reports WHERE org_id = $1 AND report_id = $2", [ada.orgId, runningId]);
  expect(stillRunning).toEqual({ status: "running", approved_by: null });

  // Approving a waiting run that was already claimed by another admin changes nothing.
  const claimedId = crypto.randomUUID();
  await sql(
    `INSERT INTO reports (org_id, report_id, user_id, year, status, current_step, approved_by)
     VALUES ($1, $2, $3, 2026, 'waiting_for_approval', 'wait-for-approval', $4)`,
    [ada.orgId, claimedId, member.userId, colleague.userId],
  );
  const duplicateApprove = await callConfirmedTool(ada, "approve_report", { runId: claimedId });
  expect(duplicateApprove.isError).toBe(true);
  expect(duplicateApprove.content[0].text).toContain("already been approved");
  const [stillClaimed] = await sql("SELECT status, approved_by FROM reports WHERE org_id = $1 AND report_id = $2", [ada.orgId, claimedId]);
  expect(stillClaimed).toEqual({ status: "waiting_for_approval", approved_by: colleague.userId });
});

it("routes an enterprise company's report to its own database", async () => {
  const expected = await directSqlSummary(eve.orgId, 2026, enterpriseUrls.admin);

  await using workflow = await introspectWorkflow(env.SALES_REPORTS);
  const started = await callTool(eve, "start_sales_report", { year: 2026 });
  const { runId } = started.structuredContent;
  const [instance] = await workflow.get();
  await instance.waitForStepResult({ name: "save-report" });

  const approved = await callConfirmedTool(eve, "approve_report", { runId });
  expect(approved.isError).not.toBe(true);
  await instance.waitForStatus("complete");

  // Shared database has no row for Eve; enterprise database holds the published report.
  expect(await sql("SELECT count(*)::integer AS n FROM reports WHERE org_id = $1", [eve.orgId], urls.admin)).toEqual([{ n: 0 }]);
  expect(await sql("SELECT status, approved_by FROM reports WHERE org_id = $1 AND report_id = $2", [eve.orgId, runId], enterpriseUrls.admin))
    .toEqual([{ status: "published", approved_by: eve.userId }]);

  const status = await callTool(eve, "get_report_status", { runId });
  expect(status.structuredContent.status).toBe("published");
  expect(status.structuredContent.summary).toEqual(expected);
});
