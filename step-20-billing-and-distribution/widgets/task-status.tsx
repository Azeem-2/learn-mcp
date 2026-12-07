import type { App } from "@modelcontextprotocol/ext-apps/react";
import { useEffect, useState } from "react";
import { callTool } from "./host";
import { Report } from "./lib";
import type { ReportSummary } from "./lib";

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

  const note = report.reason ?? (stopped && !finished && !problem ? "Stopped checking after 10 minutes." : undefined);
  const noteIsProblem = Boolean(report.reason && (report.status === "failed" || report.status === "refused"));

  return (
    <Report
      title={`Sales report${period}`}
      statusLabel={statusLabel(report)}
      statusHint={!finished && !stopped ? "Checking for updates…" : undefined}
      note={note}
      noteIsProblem={noteIsProblem}
      error={problem}
      summary={report.summary}
      actions={stopped && !finished && runId
        ? <button type="button" onClick={() => { setProblem(undefined); setAttempt((n) => n + 1); }}>Check again</button>
        : undefined}
    />
  );
}
