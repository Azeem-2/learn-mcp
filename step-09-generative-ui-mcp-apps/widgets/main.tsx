import { createRoot } from "react-dom/client";
import type { ReactElement } from "react";
import { Widget } from "./host";
import { OrderForm } from "./order-form";
import type { Catalog } from "./order-form";
import { OrdersTable } from "./orders-table";
import type { Orders } from "./orders-table";
import { SalesChart } from "./sales-chart";
import type { Sales } from "./sales-chart";

// One script holds every widget. The page says which one to show.
const widgets: Record<string, ReactElement> = {
  "orders-table": <Widget<Orders>>{(data, app, input) => <OrdersTable first={data} app={app} input={input} />}</Widget>,
  "sales-chart": <Widget<Sales>>{(data) => <SalesChart {...data} />}</Widget>,
  "order-form": <Widget<Catalog>>{(data, app) => <OrderForm first={data} app={app} />}</Widget>,
};
createRoot(document.getElementById("root")!).render(widgets[document.body.dataset.widget!]);
