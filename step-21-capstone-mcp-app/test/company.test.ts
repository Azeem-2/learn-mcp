import { env } from "cloudflare:workers";
import { beforeEach, expect, it } from "vitest";
import { callConfirmedTool, callTool, mcpRequest } from "./mcp-http";
import { Browser, connect, fetchWorker, random } from "./oauth";
import type { Person } from "./oauth";

let ada: Person;
beforeEach(async () => { ada = await connect("Ada"); });
const password = "a-long-test-password";
const emailOf = async ({ userId }: Person) => (await env.AUTH_DB.prepare("SELECT email FROM user WHERE id = ?").bind(userId).first<string>("email"))!;

async function invite(role: "staff" | "manager") {
  const email = `guest-${random().slice(0, 8)}@example.com`.toLowerCase();
  const { link } = (await callTool(ada, "invite_member", { email, role })).structuredContent;
  const guest = new Browser();
  await guest.json("/api/auth/sign-up/email", { email, name: "Guest", password });
  const invitationId = new URL(link).searchParams.get("id");
  return { email, guest, link, accept: (browser = guest) => browser.fetch("/api/auth/organization/accept-invitation", { invitationId }) };
}

it("lets only the invited person join with a verified email and refuses staff on every manager tool", async () => {
  const { email, guest, link, accept } = await invite("staff");
  expect((await fetchWorker(new Request(link))).status).toBe(200);
  expect((await accept()).status).toBe(403); // Not verified yet.
  await env.AUTH_DB.prepare("UPDATE user SET emailVerified = 1").run();
  expect((await accept((await connect("Stranger")).browser)).status).toBe(403);
  expect((await accept()).status).toBe(200);
  expect((await accept()).status).toBe(400); // Once only.
  const staffMember = await connect("Guest", { browser: guest, orgId: ada.orgId });

  const managerOnlyCalls: [string, Record<string, unknown>][] = [
    ["invite_member", { email: "x@example.com", role: "staff" }],
    ["remove_member", { email: await emailOf(ada) }],
    ["list_company_members", {}],
    ["update_company_settings", { currency: "EUR" }],
    ["update_playbook", { orderWindow: "Fridays" }],
    ["approve_purchase_order", { poId: 1001 }],
    ["cancel_purchase_order", { poId: 1001 }],
    ["list_audit_log", {}],
    ["save_location", { code: "STAFF", name: "Staff Depot" }],
    ["save_supplier", { name: "Staff Supplier", contactEmail: "s@example.com", leadTimeDays: 3 }],
    ["save_product", { sku: "STF-01", name: "Staff Item", category: "Misc", reorderPoint: 5, reorderQuantity: 10 }],
  ];
  for (const [name, args] of managerOnlyCalls) {
    const reply = await callTool(staffMember, name, args);
    expect(reply.isError, name).toBe(true);
    expect(reply.content[0].text, name).toContain("403 Forbidden");
  }

  expect((await callConfirmedTool(ada, "remove_member", { email })).structuredContent).toEqual({ email, removed: true });
  expect((await fetchWorker(mcpRequest(staffMember, "tools/list"))).status).toBe(403);
});

it("can't remove the only manager or someone from another company", async () => {
  for (const email of [await emailOf(ada), await emailOf(await connect("Ben"))]) {
    expect((await callConfirmedTool(ada, "remove_member", { email })).content[0].text).toContain("Nobody was removed");
  }
  const { members } = (await callTool(ada, "list_company_members")).structuredContent;
  expect(members).toHaveLength(1);
  expect(members[0].role).toBe("manager");
});

it("replaces earlier invitations and refuses one for an existing member", async () => {
  const [first, second] = [
    await callTool(ada, "invite_member", { email: "twice@example.com" }),
    await callTool(ada, "invite_member", { email: "twice@example.com", role: "manager" }),
  ];
  const { results } = await env.AUTH_DB.prepare("SELECT id, role FROM invitation WHERE email = 'twice@example.com'").all();
  expect(results).toEqual([{ id: new URL(second.structuredContent.link).searchParams.get("id"), role: "admin" }]);
  expect(first.structuredContent.link).not.toBe(second.structuredContent.link);
  expect((await callTool(ada, "invite_member", { email: await emailOf(ada) })).content[0].text).toContain("already a member");
});

it("reads and updates per-company inventory settings directly in Neon while keeping omitted fields", async () => {
  expect((await callTool(ada, "get_company_settings")).structuredContent)
    .toEqual({ currency: "USD", lowStockBufferPercent: 0, defaultLeadTimeDays: 7 });
  await callTool(ada, "update_company_settings", { currency: "GBP", lowStockBufferPercent: 15 });
  expect((await callTool(ada, "update_company_settings", { defaultLeadTimeDays: 5 })).structuredContent)
    .toEqual({ currency: "GBP", lowStockBufferPercent: 15, defaultLeadTimeDays: 5 });
  expect((await callTool(ada, "get_company_settings")).structuredContent)
    .toEqual({ currency: "GBP", lowStockBufferPercent: 15, defaultLeadTimeDays: 5 });

  for (const bad of [{}, { currency: "pounds" }, { lowStockBufferPercent: -1 }, { lowStockBufferPercent: 101 }, { defaultLeadTimeDays: 0 }, { defaultLeadTimeDays: 400 }]) {
    expect((await callTool(ada, "update_company_settings", bad)).isError, JSON.stringify(bad)).toBe(true);
  }
});
