import { createRoot } from "react-dom/client";
import type { ReactElement } from "react";
import { InventoryDashboard } from "./dashboard";
import type { DashboardData } from "./dashboard";
import { Widget } from "./host";
import { PoCard } from "./po-card";
import type { PoCardPayload } from "./po-card";
import { ReorderForm } from "./reorder-form";
import type { ReorderFormData } from "./reorder-form";
import { StockTable } from "./stock-table";
import type { StockPage } from "./stock-table";

// One script holds every widget. The page says which one to show.
const widgets: Record<string, ReactElement> = {
  "stock-table": <Widget<StockPage>>{(data, app, input) => <StockTable first={data} app={app} input={input} />}</Widget>,
  "reorder-form": <Widget<ReorderFormData>>{(data, app) => <ReorderForm first={data} app={app} />}</Widget>,
  "po-card": <Widget<PoCardPayload>>{(data, app) => <PoCard first={data} app={app} />}</Widget>,
  "inventory-dashboard": <Widget<DashboardData>>{(data, app) => <InventoryDashboard first={data} app={app} />}</Widget>,
};
createRoot(document.getElementById("root")!).render(widgets[document.body.dataset.widget!]);
