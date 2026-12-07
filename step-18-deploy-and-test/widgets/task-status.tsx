import type { App } from "@modelcontextprotocol/ext-apps/react";
import { useEffect, useState } from "react";
import { callTool, money, safeText } from "./host";

type Bucket = { name: string; orders: number; units: number; revenue: number };
type ReportSummary = {
  year: number;
  toYear?: number;
  totalOrders: number;
  totalUnits: number;
  totalRevenue: number;
  byMonth: Bucket[];
  byProduct: Bucket[];
  byCustomer: Bucket[];
};

export type ReportTask = {
  runId?: string;
  taskId?: string;
  year?: number;
  toYear?: number;
  status: string;
  currentStep?: string;
  reason?: string | null;
  approvedBy?: string | null;
  orderCount?: number;
  summary?: ReportSummary | null;
};

const pollIntervalMs = 3_000;
const maxPollMs = 10 * 60 * 1_000;
const terminalStatuses = new Set(["published", "refused", "failed", "cancelled", "completed"]);

function statusLabel(report: ReportTask) {
  switch (report.status) {
    case "running":
    case "working":
      return report.currentStep ? `Running (step ${report.currentStep})` : "Running";
    case "waiting_for_confirmation":
    case "input_required":
      return report.orderCount !== undefined
        ? `Waiting for size confirmation (${report.orderCount} orders)`
        : "Waiting for size confirmation";
    case "waiting_for_approval":
      return report.approvedBy ? "Approved, publishing…" : "Waiting for admin approval";
    case "published":
    case "completed":
      return "Published";
    case "refused":
      return "Refused";
    case "failed":
      return "Failed";
    case "cancelled":
      return "Cancelled";
    default:
      return report.status;
  }
}

function BucketTable({ title, label, rows }: { title: string; label: string; rows: Bucket[] }) {
  if (!rows.length) return null;
  return (
    <details open>
      <summary>{title}</summary>
      <div className="scroll">
        <table>
          <thead>
            <tr><th>{label}</th><th className="number">Orders</th><th className="number">Units</th><th className="number">Revenue</th></tr>
          </thead>
          <tbody>
            {rows.map((row, index) => (
              <tr key={index}>
                <td>{safeText(row.name)}</td>
                <td className="number">{row.orders}</td>
                <td className="number">{row.units}</td>
                <td className="number">{money(row.revenue)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </details>
  );
}

export function TaskStatus({ first, app }: { first: ReportTask; app: App }) {
  const [report, setReport] = useState(first);
  const [problem, setProblem] = useState<string>();
  const [stopped, setStopped] = useState(false);
  const [attempt, setAttempt] = useState(0);

  const runId = report.runId ?? report.taskId;
  const finished = terminalStatuses.has(report.status);

  useEffect(() => {
    if (!runId || finished) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const startedAt = Date.now();
    setStopped(false);

    const poll = async () => {
      if (!active) return;
      if (Date.now() - startedAt >= maxPollMs) {
        setStopped(true);
        return;
      }
      const reply = await callTool<ReportTask>(app, "get_report_status", { runId });
      if (!active) return;
      if (reply.problem) {
        setProblem(reply.problem);
        setStopped(true);
        return;
      }
      if (reply.data) {
        setProblem(undefined);
        setReport(reply.data);
        if (terminalStatuses.has(reply.data.status)) return;
      }
      if (Date.now() - startedAt >= maxPollMs) {
        setStopped(true);
        return;
      }
      timer = setTimeout(poll, pollIntervalMs);
    };

    timer = setTimeout(poll, pollIntervalMs);
    return () => {
      active = false;
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [app, runId, finished, attempt]);

  const period = report.year === undefined
    ? ""
    : report.toYear && report.toYear > report.year ? ` (${report.year}–${report.toYear})` : ` (${report.year})`;

  return <>
    <h1>Sales report{period}</h1>
    <p role="status">
      <strong>{statusLabel(report)}</strong>
      {!finished && !stopped && <span className="quiet"> · Checking for updates…</span>}
    </p>
    {report.reason && <p className={report.status === "failed" || report.status === "refused" ? "problem" : "quiet"}>{report.reason}</p>}
    {problem && <p className="problem" role="alert">{problem}</p>}
    {stopped && !finished && !problem && <p className="quiet">Stopped checking after 10 minutes.</p>}
    {stopped && !finished && runId && (
      <div className="actions"><button onClick={() => { setProblem(undefined); setAttempt((n) => n + 1); }}>Check again</button></div>
    )}
    {report.summary && <>
      <p className="quiet">
        {report.summary.totalOrders} orders · {report.summary.totalUnits} units · Total revenue {money(report.summary.totalRevenue)}
      </p>
      <BucketTable title="By month" label="Month" rows={report.summary.byMonth} />
      <BucketTable title="Top products" label="Product" rows={report.summary.byProduct} />
      <BucketTable title="Top customers" label="Customer" rows={report.summary.byCustomer} />
    </>}
  </>;
}
