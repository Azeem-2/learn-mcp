import { env } from "cloudflare:workers";
import { beforeEach, expect, it } from "vitest";
import { getSettings, updateSettings } from "../src/settings";
import type { Tenant } from "../src/tenant";
import { callConfirmedTool, callTool, mcpRequest } from "./mcp-http";
import { Browser, connect, fetchWorker, random } from "./oauth";
import type { Person } from "./oauth";

let ada: Person;
beforeEach(async () => { ada = await connect("Ada"); });
const password = "a-long-test-password";
const emailOf = async ({ userId }: Person) => (await env.AUTH_DB.prepare("SELECT email FROM user WHERE id = ?").bind(userId).first<string>("email"))!;

async function invite(role: string) {
  const email = `guest-${random().slice(0, 8)}@example.com`.toLowerCase();
  const { link } = (await callTool(ada, "invite_member", { email, role })).structuredContent;
  const guest = new Browser();
  await guest.json("/api/auth/sign-up/email", { email, name: "Guest", password });
  const invitationId = new URL(link).searchParams.get("id");
  return { email, guest, link, accept: (browser = guest) => browser.fetch("/api/auth/organization/accept-invitation", { invitationId }) };
}

it("lets only the invited person join, and only with a verified email", async () => {
  const { email, guest, link, accept } = await invite("member");
  expect((await fetchWorker(new Request(link))).status).toBe(200);
  expect((await accept()).status).toBe(403); // Not verified yet.
  await env.AUTH_DB.prepare("UPDATE user SET emailVerified = 1").run();
  expect((await accept((await connect("Stranger")).browser)).status).toBe(403);
  expect((await accept()).status).toBe(200);
  expect((await accept()).status).toBe(400); // Once only.
  const colleague = await connect("Guest", { browser: guest, orgId: ada.orgId });

  for (const [name, args] of [["invite_member", { email: "x@example.com" }], ["remove_member", { email: await emailOf(ada) }], ["list_company_members", {}], ["update_company_settings", { currency: "EUR" }], ["update_company_playbook", { monthlyTarget: 1000 }]] as const) {
    expect((await callTool(colleague, name, args)).content[0].text, name).toContain("403 Forbidden");
  }
  expect((await callConfirmedTool(ada, "remove_member", { email })).structuredContent).toEqual({ email, removed: true });
  expect((await fetchWorker(mcpRequest(colleague, "tools/list"))).status).toBe(403);
});

it("can't remove the only admin or someone from another company", async () => {
  for (const email of [await emailOf(ada), await emailOf(await connect("Ben"))]) {
    expect((await callConfirmedTool(ada, "remove_member", { email })).content[0].text).toContain("Nobody was removed");
  }
  expect((await callTool(ada, "list_company_members")).structuredContent.members).toHaveLength(1);
});

it("replaces earlier invitations and refuses one for a member", async () => {
  const [first, second] = [await callTool(ada, "invite_member", { email: "twice@example.com" }), await callTool(ada, "invite_member", { email: "twice@example.com", role: "admin" })];
  const { results } = await env.AUTH_DB.prepare("SELECT id, role FROM invitation WHERE email = 'twice@example.com'").all();
  expect(results).toEqual([{ id: new URL(second.structuredContent.link).searchParams.get("id"), role: "admin" }]);
  expect(first.structuredContent.link).not.toBe(second.structuredContent.link);
  expect((await callTool(ada, "invite_member", { email: await emailOf(ada) })).content[0].text).toContain("already a member");
});

it("still reads and saves settings when the cache is down", async () => {
  const broken = async () => { throw new Error("KV limit reached"); };
  const tenant: Tenant = { ...ada, role: "admin", tier: "shared", database: "HYPERDRIVE" };
  const down = { ...env, CACHE: { get: broken, put: broken, delete: broken } as unknown as KVNamespace };
  expect((await updateSettings(down, tenant, { currency: "EUR" })).currency).toBe("EUR");
  expect((await getSettings(down, tenant)).currency).toBe("EUR");
});

it("keeps settings that a change leaves out", async () => {
  await callTool(ada, "update_company_settings", { currency: "PKR", salesThreshold: 2500.5 });
  expect((await callTool(ada, "update_company_settings", { fiscalYearStartMonth: 7 })).structuredContent)
    .toEqual({ currency: "PKR", salesThreshold: 2500.5, fiscalYearStartMonth: 7 });
  expect((await callTool(ada, "get_company_settings")).structuredContent.fiscalYearStartMonth).toBe(7);
  for (const bad of [{}, { currency: "rupees" }, { fiscalYearStartMonth: 13 }, { salesThreshold: 0.001 }, { salesThreshold: -1 }]) {
    expect((await callTool(ada, "update_company_settings", bad)).isError).toBe(true);
  }
});
