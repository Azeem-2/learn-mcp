import { beforeAll, expect, it } from "vitest";
import { copyDemo } from "../scripts/copy-demo";
import { callTool, legacy, mcpRequest, modern, rpc } from "./mcp-http";
import { connect, fetchWorker } from "./oauth";
import type { Person } from "./oauth";
import { urls } from "./sql";

let ada: Person;
beforeAll(async () => {
  ada = await connect("Ada");
  await copyDemo(urls.owner, ada.orgId);
});

it("lists the same tools on both protocol versions, and none accepts SQL, a company or a user", async () => {
  const expectedTools = [
    "list_stock", "get_product", "record_stock_movement", "list_suppliers",
    "save_location", "save_supplier", "save_product",
    "add_to_po_draft", "view_po_draft", "clear_po_draft", "submit_po_draft",
    "open_reorder_form", "list_purchase_orders", "get_purchase_order",
    "approve_purchase_order", "receive_purchase_order", "cancel_purchase_order",
    "show_inventory_dashboard",
    "list_my_companies", "list_company_members", "invite_member", "remove_member",
    "get_company_settings", "update_company_settings", "get_reorder_guide", "update_playbook", "list_audit_log",
  ];
  for (const version of [modern, legacy]) {
    const { tools } = (await rpc(ada, "tools/list", {}, version)).result;
    expect(tools.map(({ name }: { name: string }) => name)).toEqual(expectedTools);
    for (const { name, annotations, inputSchema, outputSchema } of tools) {
      expect({ name, writes: !annotations.readOnlyHint }).toEqual({
        name,
        writes: /^(record|save|add|clear|submit|approve|receive|cancel|invite|remove|update)_/.test(name),
      });
      expect(outputSchema.type).toBe("object");
      // Every tool refuses arguments it doesn't list, so a company or user can't be slipped in.
      expect(inputSchema.additionalProperties, name).toBe(false);
      expect(JSON.stringify(inputSchema), name).not.toMatch(/"(org|user|tenant|company|sql|html)\w*":/i);
    }
  }
});

it("refuses an unknown host, an untrusted origin and an unknown path", async () => {
  expect((await fetchWorker(new Request("http://localhost/other"))).status).toBe(404);
  for (const [name, value] of [["host", "untrusted.example"], ["origin", "https://untrusted.example"]]) {
    const request = mcpRequest(ada, "tools/list");
    request.headers.set(name, value);
    expect((await fetchWorker(request)).status).toBe(403);
  }
});

it("declares only the Skills extension in server/discover without Tasks, Events or Prompts", async () => {
  const discover = await rpc(ada, "server/discover", {}, modern);
  expect(discover.result.capabilities.extensions).toEqual({
    "io.modelcontextprotocol/skills": {},
  });
  expect(discover.result.capabilities.tasks).toBeUndefined();
  expect(discover.result.capabilities.prompts).toBeUndefined();
  expect((await rpc(ada, "prompts/list", {}, modern, 1, {}, 404)).error?.code).toBe(-32601);
});

it("supports the legacy initialize sequence without a session", async () => {
  const start = await rpc(ada, "initialize", { protocolVersion: legacy, clientInfo: { name: "tests", version: "1.0.0" }, capabilities: {} }, legacy);
  expect(start.result).toMatchObject({
    protocolVersion: legacy,
    serverInfo: { name: "learn-mcp-step-21" },
    capabilities: { tools: {} },
  });
});

it("keeps 20 concurrent calls matched to their own requests on both protocol versions", async () => {
  const skus = ["NW-TEA-01", "NW-COF-02", "NW-OIL-03", "NW-SPC-04"];
  const replies = await Promise.all(Array.from({ length: 20 }, (_, index) =>
    callTool(ada, "get_product", { sku: skus[index % 4] }, [modern, legacy][index % 2], index + 1)));
  expect(replies.map(({ structuredContent }) => structuredContent.product.sku))
    .toEqual(replies.map((_, index) => skus[index % 4]));
});
