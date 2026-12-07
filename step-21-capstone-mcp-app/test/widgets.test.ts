import { beforeAll, expect, it } from "vitest";
import { rpc } from "./mcp-http";
import { connect } from "./oauth";
import type { Person } from "./oauth";

const widgets = ["inventory-dashboard", "po-card", "reorder-form", "stock-table"];
const uris = widgets.map((name) => `ui://stockroom/${name}.html`);
const maxBundleBytes = 1_000_000;

let ada: Person;
let ben: Person;
beforeAll(async () => {
  [ada, ben] = [await connect("Ada"), await connect("Ben")];
});

it("lists exactly the four Stockroom Inventory widget resources", async () => {
  const { resources } = (await rpc(ada, "resources/list")).result;
  expect(resources.map(({ uri }: { uri: string }) => uri).sort()).toEqual(uris);
});

it("links tools only to listed widgets and uses all four", async () => {
  const { tools } = (await rpc(ada, "tools/list")).result;
  const used: [string, string][] = tools
    .filter((tool: { _meta?: { ui?: { resourceUri?: string } } }) => tool._meta?.ui?.resourceUri !== undefined)
    .map((tool: { name: string; _meta: { ui: { resourceUri: string } } }) => [tool.name, tool._meta.ui.resourceUri]);
  for (const [, uri] of used) expect(uris).toContain(uri);
  expect([...new Set(used.map(([, uri]) => uri))].sort()).toEqual(uris);
  expect(Object.fromEntries(used)).toMatchObject({
    list_stock: "ui://stockroom/stock-table.html",
    open_reorder_form: "ui://stockroom/reorder-form.html",
    get_purchase_order: "ui://stockroom/po-card.html",
    submit_po_draft: "ui://stockroom/po-card.html",
    approve_purchase_order: "ui://stockroom/po-card.html",
    receive_purchase_order: "ui://stockroom/po-card.html",
    show_inventory_dashboard: "ui://stockroom/inventory-dashboard.html",
  });
});

it("serves self-contained widget pages that are identical across companies", async () => {
  expect(ada.orgId).not.toBe(ben.orgId);
  for (const name of widgets) {
    const uri = `ui://stockroom/${name}.html`;
    const adaContents = (await rpc(ada, "resources/read", { uri })).result.contents;
    const benContents = (await rpc(ben, "resources/read", { uri })).result.contents;
    expect(adaContents).toHaveLength(1);
    const [fromAda] = adaContents;
    const [fromBen] = benContents;
    expect(fromAda.mimeType).toBe("text/html;profile=mcp-app");
    expect(fromAda.text).toMatch(new RegExp(`<body\\b[^>]*data-widget="${name}"`));
    const markup = fromAda.text.replace(/(<script\b[^>]*>)[\s\S]*?(<\/script>)/gi, "$1$2");
    expect(markup, name).not.toMatch(/<script\b[^>]*\bsrc\b|<link\b|@import\b|url\(\s*['"]?http/i);
    expect(new TextEncoder().encode(fromAda.text).byteLength, `${name} bundle size`).toBeLessThan(maxBundleBytes);
    expect(fromAda.text, name).toBe(fromBen.text);
  }
});
