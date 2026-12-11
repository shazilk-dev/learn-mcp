import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { Notice } from "./shared/Notice";
import { barShares, compact, monthLabel, money } from "./shared/format";
import type { SummaryResult } from "./shared/types";
import { useWidget } from "./shared/useWidget";
import "./shared/theme.css";

const isSummary = (v: unknown): v is SummaryResult =>
  typeof v === "object" && v !== null && Array.isArray((v as SummaryResult).rows) && typeof (v as SummaryResult).totals === "object";

// A bar chart drawn by hand in SVG: no chart library, so the widget stays small.
// Months become columns; products and customers become horizontal bars (their
// names are long). Every bar is also in the data table below, for screen readers.
function SalesChart() {
  const { state, connectionError } = useWidget("stockroom-sales-chart", isSummary);
  if (connectionError) return <Notice text={connectionError} isError />;
  if (state.kind === "waiting") return <Notice text="Loading the sales chart…" />;
  if (state.kind === "message") return <Notice text={state.text} isError={state.isError} />;

  const s = state.data;
  if (s.rows.length === 0) return <Notice text={`No sales in ${s.period.label}.`} />;
  const shares = barShares(s.rows.map((r) => r.revenue));
  const byMonth = s.group_by === "month";

  return (
    <main>
      <h1>Sales by {s.group_by}</h1>
      <p className="sub">
        {s.period.label}: {money(s.totals.revenue, s.currency)} from {s.totals.orders} orders ({s.totals.units} units)
      </p>
      {byMonth ? <Columns s={s} shares={shares} /> : <Bars s={s} shares={shares} />}
      <details>
        <summary>Show the numbers</summary>
        <div className="table-wrap">
          <table>
            <caption className="sr-only">Sales by {s.group_by}, {s.period.label}</caption>
            <thead>
              <tr>
                <th scope="col">{s.group_by}</th>
                <th scope="col" className="num">Orders</th>
                <th scope="col" className="num">Units</th>
                <th scope="col" className="num">Revenue</th>
              </tr>
            </thead>
            <tbody>
              {s.rows.map((r) => (
                <tr key={`${r.label}-${r.id ?? "x"}`}>
                  <th scope="row">{r.label}</th>
                  <td className="num">{r.orders ?? "-"}</td>
                  <td className="num">{r.units}</td>
                  <td className="num">
                    {money(r.revenue, s.currency)}
                    {r.below_threshold && <span className="tag"> below threshold</span>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </details>
    </main>
  );
}

function fill(below?: boolean) {
  return below ? "var(--w-warn)" : "var(--w-accent)";
}

function Bars({ s, shares }: { s: SummaryResult; shares: number[] }) {
  const rowH = 28;
  const labelW = 150;
  const barMax = 230;
  const h = s.rows.length * rowH;
  return (
    <svg role="img" aria-label={`Bar chart of revenue by ${s.group_by}`} viewBox={`0 0 ${labelW + barMax + 60} ${h}`} width="100%" style={{ maxWidth: 520 }}>
      {s.rows.map((r, i) => (
        <g key={`${r.label}-${i}`} transform={`translate(0 ${i * rowH})`}>
          <text x={labelW - 6} y={17} textAnchor="end" fontSize="12" fill="var(--w-text)">
            {r.label.length > 22 ? `${r.label.slice(0, 21)}…` : r.label}
          </text>
          <rect x={labelW} y={5} width={Math.max(2, shares[i] * barMax)} height={16} rx={3} fill={fill(r.below_threshold)} />
          <text x={labelW + Math.max(2, shares[i] * barMax) + 5} y={17} fontSize="11" fill="var(--w-text2)">
            {compact(r.revenue)}
          </text>
        </g>
      ))}
    </svg>
  );
}

function Columns({ s, shares }: { s: SummaryResult; shares: number[] }) {
  const colW = Math.max(18, Math.min(40, Math.floor(480 / s.rows.length)));
  const chartH = 150;
  const w = s.rows.length * colW + 10;
  return (
    <div className="table-wrap">
      <svg role="img" aria-label="Column chart of revenue by month" viewBox={`0 0 ${w} ${chartH + 34}`} width={w} style={{ maxWidth: "100%" }}>
        {s.rows.map((r, i) => {
          const barH = shares[i] * chartH;
          return (
            <g key={r.label} transform={`translate(${5 + i * colW} 0)`}>
              <rect x={3} y={chartH - barH + 14} width={colW - 6} height={Math.max(1, barH)} rx={2} fill={fill(r.below_threshold)} />
              <text x={colW / 2} y={chartH + 28} textAnchor="middle" fontSize="9" fill="var(--w-text2)">
                {colW >= 30 || i % 3 === 0 ? monthLabel(r.label) : ""}
              </text>
              <title>{`${r.label}: ${money(r.revenue, s.currency)}`}</title>
            </g>
          );
        })}
      </svg>
    </div>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <SalesChart />
  </StrictMode>,
);
