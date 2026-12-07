import { beforeAll, expect, it } from "vitest";
import { rpc } from "./mcp-http";
import { connect } from "./oauth";
import type { Person } from "./oauth";

const widgets = ["order-form", "orders-table", "sales-chart"];
const uris = widgets.map((name) => `ui://stockroom/${name}.html`);

let ada: Person;
let ben: Person;
beforeAll(async () => {
  [ada, ben] = [await connect("Ada"), await connect("Ben")];
});

it("lists exactly the three widget resources", async () => {
  const { resources } = (await rpc(ada, "resources/list")).result;
  expect(resources.map(({ uri }: { uri: string }) => uri).sort()).toEqual(uris);
});

it("links tools only to listed widgets, and uses all three", async () => {
  const { tools } = (await rpc(ada, "tools/list")).result;
  const used = tools
    .filter((tool: { _meta?: { ui?: { resourceUri?: string } } }) => tool._meta?.ui?.resourceUri !== undefined)
    .map((tool: { _meta: { ui: { resourceUri: string } } }) => tool._meta.ui.resourceUri);
  for (const uri of used) expect(uris).toContain(uri);
  expect([...new Set(used)].sort()).toEqual(uris);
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
    expect(fromAda.text, name).toBe(fromBen.text);
  }
});
