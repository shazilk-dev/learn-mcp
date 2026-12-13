import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { BarChart, ColumnChart, type ChartItem } from "./library/Chart";
import { DataTable } from "./library/DataTable";
import { Notice } from "./shared/Notice";
import { monthLabel, money } from "./shared/format";
import type { SummaryResult } from "./shared/types";
import { useWidget } from "./shared/useWidget";
import "./shared/theme.css";

const isSummary = (v: unknown): v is SummaryResult =>
  typeof v === "object" && v !== null && Array.isArray((v as SummaryResult).rows) && typeof (v as SummaryResult).totals === "object";

// Months become columns; products and customers become horizontal bars (their
// names are long). Every bar is also in the data table below, for screen readers.
function SalesChart() {
  const { state, connectionError } = useWidget("stockroom-sales-chart", isSummary);
  if (connectionError) return <Notice text={connectionError} isError />;
  if (state.kind === "waiting") return <Notice text="Loading the sales chart…" />;
  if (state.kind === "message") return <Notice text={state.text} isError={state.isError} />;

  const s = state.data;
  if (s.rows.length === 0) return <Notice text={`No sales in ${s.period.label}.`} />;
  const byMonth = s.group_by === "month";
  const items: ChartItem[] = s.rows.map((r) => ({
    label: byMonth ? monthLabel(r.label) : r.label,
    value: r.revenue,
    tone: r.below_threshold ? "warn" : "accent",
    title: `${r.label}: ${money(r.revenue, s.currency)}`,
  }));

  return (
    <main>
      <h1>Sales by {s.group_by}</h1>
      <p className="sub">
        {s.period.label}: {money(s.totals.revenue, s.currency)} from {s.totals.orders} {s.totals.orders === 1 ? "order" : "orders"} ({s.totals.units} units)
      </p>
      {byMonth ? <ColumnChart items={items} ariaLabel="Column chart of revenue by month" /> : <BarChart items={items} ariaLabel={`Bar chart of revenue by ${s.group_by}`} />}
      <details>
        <summary>Show the numbers</summary>
        <DataTable
          caption={`Sales by ${s.group_by}, ${s.period.label}`}
          columns={[{ title: s.group_by }, { title: "Orders", num: true }, { title: "Units", num: true }, { title: "Revenue", num: true }]}
          rows={s.rows.map((r) => [
            r.label,
            r.orders ?? "-",
            r.units,
            <>
              {money(r.revenue, s.currency)}
              {r.below_threshold && <span className="tag"> below threshold</span>}
            </>,
          ])}
        />
      </details>
    </main>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <SalesChart />
  </StrictMode>,
);
