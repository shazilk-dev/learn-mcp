import { StrictMode, useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { Notice } from "./shared/Notice";
import { barShares, compact, money, monthLabel } from "./shared/format";
import { MAX_POLLS, POLL_MS, clampProgress, isReportStarted, isReportStatus, shouldPoll, statusLabel } from "./shared/report";
import type { ReportStarted, ReportStatus } from "./shared/types";
import { textOf, useWidget } from "./shared/useWidget";
import "./shared/theme.css";

// Step 14: the TaskStatus screen. It shows a sales report's progress while the
// Workflow runs, then the finished report.
//
// It works with what the tool sent:
//   - get_report_status, or a finished task's result: the status itself
//   - generate_sales_report in an app without Tasks: only the report_id
// While the report is RUNNING it asks get_report_status again every 5 seconds
// (standard MCP Apps call, through the host, under the user's own sign-in).
// When the report waits for a person, it stops asking and shows a Refresh button.
const isData = (v: unknown): v is ReportStatus | ReportStarted => isReportStatus(v) || isReportStarted(v);

function TaskStatus() {
  const { state, connectionError, call } = useWidget("stockroom-task-status", isData);
  const [latest, setLatest] = useState<ReportStatus | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const polls = useRef(0);

  const first = state.kind === "data" ? state.data : null;
  const id = latest?.report_id ?? first?.report_id ?? null;
  const shown: ReportStatus | null = latest ?? (first && isReportStatus(first) ? first : null);

  async function refresh() {
    if (!id) return;
    try {
      const result = (await call("get_report_status", { report_id: id })) as { isError?: boolean; structuredContent?: unknown; content?: { type: string; text?: string }[] };
      if (result.isError || !isReportStatus(result.structuredContent)) return setProblem(textOf(result) || "Could not read the report's status.");
      setProblem(null);
      setLatest(result.structuredContent);
    } catch (error) {
      setProblem(`Could not reach the server: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  // Ask again while it runs (or straight away when we only have the id).
  useEffect(() => {
    if (!id) return;
    if (shown && !shouldPoll(shown)) return;
    if (polls.current >= MAX_POLLS) return;
    const timer = setTimeout(() => {
      polls.current++;
      void refresh();
    }, shown ? POLL_MS : 0);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id, shown?.status, shown?.progress, shown?.current_step]);

  if (connectionError) return <Notice text={connectionError} isError />;
  if (state.kind === "waiting") return <Notice text="Starting the sales report…" />;
  if (state.kind === "message") return <Notice text={state.text} isError={state.isError} />;
  if (!shown) return <Notice text={problem ?? "Report started. Reading its status…"} isError={Boolean(problem)} />;

  const progress = shown.status === "published" || shown.status === "awaiting_approval" ? 100 : clampProgress(shown.progress);
  const stopped = shown.finished && shown.status !== "published";
  return (
    <main>
      <h1>Sales report</h1>
      <p className="sub">
        {monthLabel(shown.from_month)}, {shown.months} {shown.months === 1 ? "month" : "months"} · {shown.report_id.slice(0, 8)}
      </p>
      <div
        className="bar"
        role="progressbar"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={progress}
        aria-label="Report progress"
      >
        <div className={`fill${stopped ? " stopped" : ""}`} style={{ width: `${progress}%` }} />
      </div>
      <p className="row" role="status">
        <span>{statusLabel(shown)}</span>
        <span className="spacer" />
        {!shown.finished && !shouldPoll(shown) && (
          <button type="button" onClick={() => void refresh()}>
            Refresh
          </button>
        )}
      </p>
      {problem && <Notice text={problem} isError />}
      {shown.next_step && !shown.finished && <p className="sub">{shown.next_step}</p>}
      {shown.report && <Report s={shown} />}
    </main>
  );
}

function Report({ s }: { s: ReportStatus }) {
  const r = s.report!;
  const shares = barShares(r.months.map((m) => m.revenue));
  return (
    <section aria-label="The report">
      <p>
        <strong>{money(r.total_revenue, s.currency)}</strong> from {r.total_orders} orders. Best month: {r.best_month ? monthLabel(r.best_month) : "none"}.
      </p>
      <div className="table-wrap">
        <svg role="img" aria-label="Revenue by month" viewBox={`0 0 ${r.months.length * 22 + 4} 90`} width="100%" style={{ maxWidth: 560 }}>
          {r.months.map((m, i) => (
            <g key={m.month} transform={`translate(${2 + i * 22} 0)`}>
              <rect x={2} y={74 - shares[i]! * 70} width={18} height={Math.max(1, shares[i]! * 70)} rx={2} fill="var(--w-accent)" />
              <text x={11} y={86} textAnchor="middle" fontSize="7" fill="var(--w-text2)">
                {i % 3 === 0 ? monthLabel(m.month) : ""}
              </text>
              <title>{`${m.month}: ${money(m.revenue, s.currency)}`}</title>
            </g>
          ))}
        </svg>
      </div>
      <div className="row two">
        <Top title="Top products" rows={r.top_products.map((p) => [p.name, p.revenue])} currency={s.currency} />
        <Top title="Top customers" rows={r.top_customers.map((c) => [c.name, c.revenue])} currency={s.currency} />
      </div>
    </section>
  );
}

function Top({ title, rows, currency }: { title: string; rows: [string, number][]; currency: string }) {
  return (
    <table>
      <caption className="sub">{title}</caption>
      <tbody>
        {rows.length === 0 && (
          <tr>
            <td>None</td>
          </tr>
        )}
        {rows.map(([name, revenue], i) => (
          <tr key={`${name}-${i}`}>
            <th scope="row" className="wrap">
              {name}
            </th>
            <td className="num" title={money(revenue, currency)}>
              {compact(revenue)}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <TaskStatus />
  </StrictMode>,
);
