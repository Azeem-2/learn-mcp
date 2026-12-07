import { env } from "cloudflare:workers";
import { beforeAll, expect, it } from "vitest";
import { copyDemo } from "../../scripts/copy-demo";
import { inTenantDatabase, resolveTenant, tenantObjectName } from "../../src/tenant";
import { callTool } from "../mcp-http";
import { connect } from "../oauth";
import type { Person } from "../oauth";
import { urls } from "../sql";

let ada: Person;
let ben: Person;
const join = (orgId: string, userId: string, role: string) => env.AUTH_DB
  .prepare("INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)")
  .bind(crypto.randomUUID(), orgId, userId, role, new Date().toISOString()).run();
const leave = (orgId: string, userId: string) => env.AUTH_DB
  .prepare("DELETE FROM member WHERE organizationId = ? AND userId = ?").bind(orgId, userId).run();

beforeAll(async () => {
  [ada, ben] = [await connect("Ada"), await connect("Ben")];
  await copyDemo(urls.owner, ada.orgId, "stockroom-northwind");
  await copyDemo(urls.owner, ben.orgId, "stockroom-harbor");
});

it("fails closed when the Hyperdrive binding is missing", () => {
  const missingEnv = { ...env, HYPERDRIVE: undefined as unknown as Hyperdrive };
  expect(() => inTenantDatabase(missingEnv, { orgId: ada.orgId }, async () => "read")).toThrow("binding is missing");
});

it("gives one person in two companies only the company they connected to, with per-company roles", async () => {
  await join(ben.orgId, ada.userId, "member");
  const atBen = await connect("Ada", { browser: ada.browser, orgId: ben.orgId });
  const connectedCompany = async (person: Person) =>
    (await callTool(person, "list_my_companies")).structuredContent.companies
      .filter(({ connected }: { connected: boolean }) => connected)
      .map(({ name }: { name: string }) => name);
  expect([await connectedCompany(ada), await connectedCompany(atBen)]).toEqual([["Ada's company"], ["Ben's company"]]);

  await callTool(ada, "update_company_settings", { currency: "PKR" });
  await callTool(ben, "update_company_settings", { currency: "GBP" });
  expect((await callTool(ada, "get_company_settings")).structuredContent.currency).toBe("PKR");
  expect((await callTool(atBen, "get_company_settings")).structuredContent.currency).toBe("GBP");

  // A manager at home is still staff in Ben's company.
  expect((await callTool(atBen, "update_company_settings", { currency: "USD" })).content[0].text).toContain("403 Forbidden");
  await leave(ben.orgId, ada.userId);
});

it("refuses a company or user named in any tool's input", async () => {
  for (const name of ["get_company_settings", "list_stock", "list_suppliers", "list_purchase_orders", "list_company_members", "list_my_companies"]) {
    for (const argument of ["org_id", "orgId", "userId", "company"]) {
      expect((await callTool(ada, name, { [argument]: ben.orgId })).isError, `${name} ${argument}`).toBe(true);
    }
  }
});

it("re-checks membership and role from D1 on every resolveTenant call", async () => {
  await join(ada.orgId, ben.userId, "admin");
  expect(await resolveTenant(env, { orgId: ada.orgId, userId: ben.userId })).toMatchObject({ role: "manager" });
  await env.AUTH_DB.prepare("UPDATE member SET role = 'member' WHERE organizationId = ? AND userId = ?").bind(ada.orgId, ben.userId).run();
  expect(await resolveTenant(env, { orgId: ada.orgId, userId: ben.userId })).toMatchObject({ role: "staff" });
  await leave(ada.orgId, ben.userId);
  expect(await resolveTenant(env, { orgId: ada.orgId, userId: ben.userId })).toBeNull();
});

it("names Durable Objects by company and user, and refuses characters that could imitate another name", () => {
  expect(tenantObjectName({ orgId: "a", userId: "b" })).toBe("org:a:user:b");
  for (const bad of ["a:b", "", "a/b", "a b"]) {
    expect(() => tenantObjectName({ orgId: bad, userId: "u1" })).toThrow();
    expect(() => tenantObjectName({ orgId: "o1", userId: bad })).toThrow();
  }
});
