import { createRoot } from "react-dom/client";
import type { ReactElement } from "react";
import { Dashboard } from "./dashboard";
import type { DashboardData } from "./dashboard";
import { Widget } from "./host";
import { OrderForm } from "./order-form";
import type { Catalog } from "./order-form";
import { OrdersTable } from "./orders-table";
import type { Orders } from "./orders-table";
import { PlanStatus } from "./plan-status";
import type { PlanStatusData } from "./plan-status";
import { SalesChart } from "./sales-chart";
import type { Sales } from "./sales-chart";
import { TaskStatus } from "./task-status";
import type { ReportTask } from "./task-status";

// One script holds every widget. The page says which one to show.
const widgets: Record<string, ReactElement> = {
  "dashboard": <Widget<DashboardData>>{(data, app) => <Dashboard first={data} app={app} />}</Widget>,
  "orders-table": <Widget<Orders>>{(data, app, input) => <OrdersTable first={data} app={app} input={input} />}</Widget>,
  "sales-chart": <Widget<Sales>>{(data) => <SalesChart {...data} />}</Widget>,
  "order-form": <Widget<Catalog>>{(data, app) => <OrderForm first={data} app={app} />}</Widget>,
  "task-status": <Widget<ReportTask>>{(data, app) => <TaskStatus first={data} app={app} />}</Widget>,
  "plan-status": <Widget<PlanStatusData>>{(data) => <PlanStatus data={data} />}</Widget>,
};
createRoot(document.getElementById("root")!).render(widgets[document.body.dataset.widget!]);
