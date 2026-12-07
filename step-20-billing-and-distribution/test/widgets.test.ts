import { beforeAll, expect, it } from "vitest";
import { rpc } from "./mcp-http";
import { connect } from "./oauth";
import type { Person } from "./oauth";

const widgets = ["dashboard", "order-form", "orders-table", "plan-status", "sales-chart", "task-status"];
const uris = widgets.map((name) => `ui://stockroom/${name}.html`);
const maxBundleBytes = 1_000_000;

let ada: Person;
let ben: Person;
beforeAll(async () => {
  [ada, ben] = [await connect("Ada"), await connect("Ben")];
});

it("lists exactly the six widget resources", async () => {
  const { resources } = (await rpc(ada, "resources/list")).result;
  expect(resources.map(({ uri }: { uri: string }) => uri).sort()).toEqual(uris);
});

it("links tools only to listed widgets, and uses all six", async () => {
  const { tools } = (await rpc(ada, "tools/list")).result;
  const used: [string, string][] = tools
    .filter((tool: { _meta?: { ui?: { resourceUri?: string } } }) => tool._meta?.ui?.resourceUri !== undefined)
    .map((tool: { name: string; _meta: { ui: { resourceUri: string } } }) => [tool.name, tool._meta.ui.resourceUri]);
  for (const [, uri] of used) expect(uris).toContain(uri);
  expect([...new Set(used.map(([, uri]) => uri))].sort()).toEqual(uris);
  expect(Object.fromEntries(used)).toMatchObject({
    show_dashboard: "ui://stockroom/dashboard.html",
    generate_sales_report: "ui://stockroom/task-status.html",
    get_report_status: "ui://stockroom/task-status.html",
    get_my_plan: "ui://stockroom/plan-status.html",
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
    // Check the HTML and styles without the bundled script body, which holds a library's new URL("https://...").
    const markup = fromAda.text.replace(/(<script\b[^>]*>)[\s\S]*?(<\/script>)/gi, "$1$2");
    expect(markup, name).not.toMatch(/<script\b[^>]*\bsrc\b|<link\b|@import\b|url\(\s*['"]?http/i);
    expect(new TextEncoder().encode(fromAda.text).byteLength, `${name} bundle size`).toBeLessThan(maxBundleBytes);
    expect(fromAda.text, name).toBe(fromBen.text);
  }
});
