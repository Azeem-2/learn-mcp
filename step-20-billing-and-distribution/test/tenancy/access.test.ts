import { env } from "cloudflare:workers";
import { beforeAll, expect, it } from "vitest";
import { copyDemo } from "../../scripts/copy-demo";
import { setTier } from "../../scripts/set-tier";
import { inTenantDatabase, resolveTenant, tenantEnvelope, tenantKey, tenantObjectName, tenantUsageObjectName } from "../../src/tenant";
import type { Tenant } from "../../src/tenant";
import { callTool } from "../mcp-http";
import { connect } from "../oauth";
import type { Person } from "../oauth";
import { enterpriseUrls, sql, urls } from "../sql";

let ada: Person; // Shared tier.
let eve: Person; // Enterprise tier.
const join = (orgId: string, userId: string, role: string) => env.AUTH_DB
  .prepare("INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)")
  .bind(crypto.randomUUID(), orgId, userId, role, new Date().toISOString()).run();
const leave = (orgId: string, userId: string) => env.AUTH_DB.prepare("DELETE FROM member WHERE organizationId = ? AND userId = ?").bind(orgId, userId).run();
const order = { customerId: 1, items: [{ productId: 1, quantity: 1 }] };

beforeAll(async () => {
  [ada, eve] = [await connect("Ada"), await connect("Eve")];
  await setTier(urls.owner, eve.orgId, "HYPERDRIVE_ENTERPRISE");
  await copyDemo(urls.owner, ada.orgId);
  await copyDemo(enterpriseUrls.owner, eve.orgId);
});

it("keeps an enterprise company's data out of the shared database, and the reverse", async () => {
  const { orderId } = (await callTool(eve, "create_order", order)).structuredContent.order;
  const count = "SELECT count(*)::integer AS n FROM orders WHERE org_id = $1";
  expect(await sql(count, [eve.orgId])).toEqual([{ n: 0 }]);
  expect(await sql(count, [ada.orgId], enterpriseUrls.admin)).toEqual([{ n: 0 }]);
  // A guessed order number from the other company.
  expect((await callTool(ada, "get_order", { orderId })).content[0].text).toContain("was not found");
});

it("stops instead of using the shared database when a company's own binding is missing", async () => {
  const tenant: Tenant = { ...eve, role: "admin", tier: "enterprise", database: "HYPERDRIVE_MISSING" };
  expect(() => inTenantDatabase(env, tenant, async () => "read")).toThrow("binding is missing");
});

it("gives one person in two companies only the company they connected to", async () => {
  await join(eve.orgId, ada.userId, "member");
  const atEve = await connect("Ada", { browser: ada.browser, orgId: eve.orgId });
  const companies = async (person: Person) => (await callTool(person, "list_my_companies")).structuredContent.companies
    .filter(({ connected }: { connected: boolean }) => connected).map(({ name }: { name: string }) => name);
  expect([await companies(ada), await companies(atEve)]).toEqual([["Ada's company"], ["Eve's company"]]);
  await callTool(ada, "update_company_settings", { currency: "PKR" });
  await callTool(eve, "update_company_settings", { currency: "GBP" });
  expect((await callTool(ada, "get_company_settings")).structuredContent.currency).toBe("PKR");
  expect((await callTool(atEve, "get_company_settings")).structuredContent.currency).toBe("GBP");
  // An admin at home is still a plain member here.
  expect((await callTool(atEve, "update_company_settings", { currency: "USD" })).content[0].text).toContain("403 Forbidden");
  await leave(eve.orgId, ada.userId);
});

it("refuses a company or user named in any tool's input", async () => {
  for (const name of ["get_company_settings", "list_orders", "list_catalog", "list_company_members", "list_my_companies"]) {
    for (const argument of ["org_id", "orgId", "userId", "company"]) {
      expect((await callTool(ada, name, { [argument]: eve.orgId })).isError, `${name} ${argument}`).toBe(true);
    }
  }
});

it("re-checks membership and role when background work opens its envelope", async () => {
  await join(ada.orgId, eve.userId, "admin");
  const envelope = tenantEnvelope((await resolveTenant(env, { orgId: ada.orgId, userId: eve.userId }))!);
  expect(Object.keys(envelope)).toEqual(["orgId", "userId", "requestId"]);
  await env.AUTH_DB.prepare("UPDATE member SET role = 'member' WHERE organizationId = ? AND userId = ?").bind(ada.orgId, eve.userId).run();
  expect(await resolveTenant(env, envelope)).toMatchObject({ role: "member", tier: "shared" });
  await leave(ada.orgId, eve.userId);
  expect(await resolveTenant(env, envelope)).toBeNull();
});

it("names keys and objects by company, and refuses parts that could imitate another name", () => {
  expect(tenantKey({ orgId: "a" }, "settings")).toBe("org:a:settings");
  expect(tenantObjectName({ orgId: "a", userId: "b" })).toBe("org:a:user:b");
  expect(tenantUsageObjectName({ orgId: "a" })).toBe("org:a");
  for (const part of ["b:settings", "", "a/b", "a b"]) expect(() => tenantKey({ orgId: "a" }, part)).toThrow();
  expect(() => tenantKey({ orgId: "a:user" }, "settings")).toThrow();
  expect(() => tenantUsageObjectName({ orgId: "a:user" })).toThrow();
});
