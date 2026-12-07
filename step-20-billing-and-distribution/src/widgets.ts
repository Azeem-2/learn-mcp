import { registerAppResource, registerAppTool, RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import page from "../dist/widgets.html";

const widgets = {
  "dashboard": "An intent-driven sales dashboard combining KPI cards, charts, orders and saved reports.",
  "orders-table": "A table of orders that can load more.",
  "sales-chart": "A chart of revenue by month, product or customer.",
  "order-form": "A form for creating an order.",
  "task-status": "Progress and finished summary for a sales report.",
  "plan-status": "Current company plan and monthly tool-call usage.",
};
type WidgetName = keyof typeof widgets;
const uriOf = (widget: WidgetName) => `ui://stockroom/${widget}.html`;
export const staticWidgetUris = new Set((Object.keys(widgets) as WidgetName[]).map(uriOf));

// Links a tool to its widget. Clients without MCP Apps ignore this and show the tool's text.
export const widgetMeta = (widget: WidgetName) => ({ ui: { resourceUri: uriOf(widget) } });
export { registerAppTool };

// The pages hold no company data. That arrives with each tool's result.
export function registerWidgets(server: McpServer) {
  for (const [name, description] of Object.entries(widgets) as [WidgetName, string][]) {
    const uri = uriOf(name);
    registerAppResource(server, name, uri, { description, mimeType: RESOURCE_MIME_TYPE }, () => ({
      contents: [{ uri, mimeType: RESOURCE_MIME_TYPE, text: page.replace('data-widget=""', `data-widget="${name}"`) }],
    }));
  }
}
