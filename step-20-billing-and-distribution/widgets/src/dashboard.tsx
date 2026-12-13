import { StrictMode, useEffect, useState, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { BarChart, ColumnChart } from "./library/Chart";
import { DataTable } from "./library/DataTable";
import { KpiCards } from "./library/KpiCards";
import { Panel } from "./library/Panel";
import { Progress } from "./library/Progress";
import { Notice } from "./shared/Notice";
import { PERIOD_CHOICES, contextText, isDashboard } from "./shared/dashboard";
import { money, monthLabel } from "./shared/format";
import type { DashboardPanel, DashboardResult, TrendPoint, ViewName } from "./shared/types";
import { textOf, useWidget } from "./shared/useWidget";
import "./shared/theme.css";

// Step 19: the dashboard. The server says which panels, in which order, with
// which data; this page only knows how to draw each APPROVED view.

const months = (points: TrendPoint[], currency: string) =>
  points.map((p) => ({
    label: monthLabel(p.month),
    value: p.revenue,
    tone: p.estimate ? ("estimate" as const) : p.highlight ? ("accent" as const) : ("muted" as const),
    title: `${p.month}: ${money(p.revenue, currency)}${p.estimate ? " (estimate)" : ""}`,
  }));

function Numbers({ points, currency }: { points: TrendPoint[]; currency: string }) {
  return (
    <details>
      <summary>Show the numbers</summary>
      <DataTable
        caption="Revenue by month"
        columns={[{ title: "Month" }, { title: "Revenue", num: true }]}
        rows={points.map((p) => [`${monthLabel(p.month)}${p.estimate ? " (estimate)" : ""}`, money(p.revenue, currency)])}
      />
    </details>
  );
}

type PanelOf<V extends ViewName> = Extract<DashboardPanel, { view: V }>;
type Draw<P> = (panel: P, currency: string) => ReactNode;

const trend: Draw<PanelOf<"revenue_trend" | "forecast">> = (p, currency) => (
  <>
    <ColumnChart items={months(p.points, currency)} ariaLabel={p.title} />
    <Numbers points={p.points} currency={currency} />
  </>
);

const ranking: Draw<PanelOf<"top_products" | "top_customers">> = (p, currency) =>
  p.rows.length === 0 ? (
    <p className="sub">No sales in this period.</p>
  ) : (
    <BarChart ariaLabel={`${p.title} by revenue`} items={p.rows.map((r) => ({ label: r.name, value: r.revenue, title: `${r.name}: ${money(r.revenue, currency)}, ${r.units} units` }))} />
  );

// THE REGISTRY: one component for each approved view, and nothing else. A view
// that is not listed here is never drawn from its data.
const REGISTRY: { [V in ViewName]: Draw<PanelOf<V>> } = {
  kpis: (p, currency) => <KpiCards cards={p.cards} currency={currency} />,
  revenue_trend: trend,
  forecast: trend,
  top_products: ranking,
  top_customers: ranking,
  recent_orders: (p, currency) => (
    <DataTable
      caption="Latest orders"
      empty="No orders in this period."
      columns={[{ title: "Order" }, { title: "Date" }, { title: "Customer" }, { title: "Total", num: true }]}
      rows={p.rows.map((o) => [o.order_id, o.order_date, o.customer, money(o.total, currency)])}
    />
  ),
  draft_order: (p, currency) => (
    <>
      {p.customer && <p>For {p.customer}</p>}
      <DataTable
        caption="Draft order lines"
        empty="No products in the draft."
        columns={[{ title: "Product" }, { title: "Quantity", num: true }, { title: "Total", num: true }]}
        rows={p.lines.map((l) => [l.product, l.quantity, money(l.line_total, currency)])}
      />
      {p.lines.length > 0 && <p>Total at today's prices: <strong>{money(p.total, currency)}</strong></p>}
    </>
  ),
  import_status: (p, currency) => (p.cards.length > 0 ? <KpiCards cards={p.cards} currency={currency} /> : null),
  report_status: (p) => (p.progress === undefined ? null : <Progress value={p.progress} label="Report progress" />),
};

function View({ panel, currency }: { panel: DashboardPanel; currency: string }) {
  const draw = Object.hasOwn(REGISTRY, panel.view) ? (REGISTRY[panel.view] as Draw<DashboardPanel>) : null;
  return (
    <Panel title={panel.title} note={panel.note}>
      {draw ? draw(panel, currency) : <p className="sub">This view can't be drawn here. Ask in the chat for its figures.</p>}
    </Panel>
  );
}

function Dashboard() {
  const { app, state, connectionError, call } = useWidget("stockroom-dashboard", isDashboard);
  const [shown, setShown] = useState<DashboardResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  // The period the user picked with a button; until then, the one the model asked for.
  const [picked, setPicked] = useState<string | null>(null);

  // A new tool call from the model replaces whatever the buttons showed.
  const fromModel = state.kind === "data" ? state.data : null;
  useEffect(() => {
    if (!fromModel) return;
    setShown(fromModel);
    setProblem(null);
    setPicked(null);
  }, [fromModel]);

  if (connectionError) return <Notice text={connectionError} isError />;
  if (state.kind === "waiting") return <Notice text="Building your dashboard…" />;
  if (state.kind === "message") return <Notice text={state.text} isError={state.isError} />;
  const d = shown ?? state.data;
  // A named month replaces the period, so then no button is marked.
  const asked = state.input.month ? null : String(state.input.period ?? "last_month");
  const current = picked ?? asked;

  // Same views, another period. The sign-in decides whose figures come back.
  async function choose(period: string) {
    setBusy(true);
    setProblem(null);
    try {
      const r = await call("show_dashboard", { views: d.views, top: d.top, period });
      if (r.isError || !isDashboard(r.structuredContent)) return setProblem(textOf(r) || "Could not change the period.");
      const next = r.structuredContent as DashboardResult;
      setShown(next);
      setPicked(period);
      // Not every app accepts this. The screen still works without it.
      await app?.updateModelContext({ content: [{ type: "text", text: contextText(next) }] }).catch(() => {});
    } catch (e) {
      setProblem(e instanceof Error ? e.message : "Could not change the period.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <main>
      <h1>Dashboard</h1>
      {d.totals && (
        <>
          <p className="sub">
            {d.period.label.charAt(0).toUpperCase() + d.period.label.slice(1)}: {money(d.totals.revenue, d.currency)} from {d.totals.orders} {d.totals.orders === 1 ? "order" : "orders"}
          </p>
          <div className="row" role="group" aria-label="Period">
            {PERIOD_CHOICES.map((c) => (
              <button key={c.period} type="button" disabled={busy} aria-pressed={current === c.period} onClick={() => void choose(c.period)}>
                {c.label}
              </button>
            ))}
          </div>
        </>
      )}
      {problem && <Notice text={problem} isError />}
      {d.panels.map((panel) => (
        <View key={panel.view} panel={panel} currency={d.currency} />
      ))}
    </main>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <Dashboard />
  </StrictMode>,
);
