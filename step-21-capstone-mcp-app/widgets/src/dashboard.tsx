import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { BarChart } from "./library/Chart";
import { DataTable } from "./library/DataTable";
import { KpiCards } from "./library/KpiCards";
import { Panel } from "./library/Panel";
import { StatusChip } from "./library/StatusChip";
import { Notice } from "./shared/Notice";
import { count, rs, units } from "./shared/format";
import { isDashboard, type KpiCard } from "./shared/types";
import { useWidget } from "./shared/useWidget";
import "./shared/theme.css";

// The shop dashboard (show_dashboard): the owner's "how is the shop doing" in
// one screen. It only reads; every figure was worked out by the server for the
// signed-in company, and the same figures are in the tool's text answer.
function Dashboard() {
  const { state, connectionError } = useWidget("stockroom-dashboard", isDashboard);

  if (connectionError) return <Notice text={connectionError} isError />;
  if (state.kind === "waiting") return <Notice text="Loading the dashboard…" />;
  if (state.kind === "message") return <Notice text={state.text} isError={state.isError} />;

  const d = state.data;
  const short = d.shortages_this_month;
  const cards: KpiCard[] = [
    { label: "Stock value (at cost)", value: d.stock_value_rs, kind: "money", note: `${count(d.products)} products` },
    { label: "Low or out", value: d.low + d.out, kind: "count", note: `${count(d.out)} out, ${count(d.low)} low`, ...(d.out > 0 ? { tone: "warn" as const } : {}) },
    { label: "Waiting for approval", value: d.orders_waiting_approval, kind: "count", note: rs(d.waiting_value_rs), ...(d.orders_waiting_approval > 0 ? { tone: "warn" as const } : {}) },
    { label: "Deliveries due", value: d.deliveries_due + d.deliveries_late, kind: "count", note: d.deliveries_late > 0 ? `${count(d.deliveries_late)} late` : "none late", ...(d.deliveries_late > 0 ? { tone: "warn" as const } : {}) },
    { label: "Short this month", value: short.units_short + short.units_damaged, kind: "count", note: `${count(short.units_short)} short, ${count(short.units_damaged)} damaged`, ...(short.orders > 0 ? { tone: "warn" as const } : {}) },
    { label: "Slow sellers", value: d.slow, kind: "count", note: "don't reorder" },
  ];

  return (
    <main>
      <h1>How the shop is doing</h1>
      <p className="sub">Stock and orders right now; sales speed from the last 4 weeks.</p>
      <KpiCards cards={cards} />

      <Panel title="Fastest sellers" note="Units sold in the last 4 weeks. Bars marked ⚠ are running low.">
        {d.fastest_movers.length === 0 ? (
          <p className="sub">No sales recorded yet.</p>
        ) : (
          <BarChart
            ariaLabel="Fastest-selling products, units sold in the last 4 weeks"
            items={d.fastest_movers.map((f) => ({
              label: f.status === "low" || f.status === "out" ? `⚠ ${f.name}` : f.name,
              value: f.sold_last_28_days,
              ...(f.status === "low" || f.status === "out" ? { tone: "warn" as const } : {}),
              title: `${f.name}: ${units(f.sold_last_28_days, f.unit)} sold, ${units(f.on_hand, f.unit)} left (${f.status})`,
            }))}
          />
        )}
      </Panel>

      <Panel title="Needs attention" note="Out or low, most urgent first.">
        <DataTable
          caption="Products that are out or low"
          columns={[{ title: "Product" }, { title: "On hand", num: true }, { title: "Status" }]}
          rows={d.needs_attention.map((p) => [
            <>
              {p.name}
              <span className="sku">{p.sku}</span>
            </>,
            units(p.on_hand, p.unit),
            <StatusChip status={p.status} />,
          ])}
          empty="Nothing is low or out."
        />
      </Panel>
    </main>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <Dashboard />
  </StrictMode>,
);
