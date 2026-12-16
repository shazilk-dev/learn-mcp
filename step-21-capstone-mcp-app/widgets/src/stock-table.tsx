import { StrictMode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { DataTable } from "./library/DataTable";
import { StatusChip } from "./library/StatusChip";
import { Notice } from "./shared/Notice";
import { count, daysLeft, unitWord } from "./shared/format";
import { isStock, type StockLine, type StockResult } from "./shared/types";
import { textOf, useWidget } from "./shared/useWidget";
import "./shared/theme.css";

// The stock table (show_stock). The model's call decides the first view; the
// filter chips and "Show more" call show_stock again from inside the screen,
// with the same supplier filter. Only the filter, supplier and paging go out:
// the company is whoever signed in.
type Filter = "all" | "low" | "out" | "slow";
const FILTERS: { key: Filter; label: (c: StockResult["counts"]) => string }[] = [
  { key: "all", label: (c) => `All ${c.products}` },
  { key: "low", label: (c) => `Low ${c.low + c.out}` },
  { key: "out", label: (c) => `Out ${c.out}` },
  { key: "slow", label: (c) => `Slow ${c.slow}` },
];
const PAGE = 50;

function StockTable() {
  const { state, connectionError, call } = useWidget("stockroom-stock-table", isStock);
  // What the screen shows now: the model's result, or one the user asked for from here.
  const [view, setView] = useState<{ filter: Filter; result: StockResult; start: number } | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  // A new call from the model starts the screen again from its result.
  useEffect(() => {
    if (state.kind === "data") {
      const f = state.input.filter;
      // If the model asked for a later page, "Show more" carries on from there.
      const start = typeof state.input.offset === "number" ? state.input.offset : 0;
      setView({ filter: f === "low" || f === "out" || f === "slow" ? f : "all", result: state.data, start });
      setProblem(null);
    }
  }, [state.kind === "data" ? state.data : null]);

  if (connectionError) return <Notice text={connectionError} isError />;
  if (state.kind === "waiting") return <Notice text="Loading stock…" />;
  if (state.kind === "message") return <Notice text={state.text} isError={state.isError} />;

  const shown = view ?? { filter: "all" as Filter, result: state.data, start: 0 };
  const { counts, items, total } = shown.result;
  const supplier = typeof state.input.supplier === "string" ? state.input.supplier : undefined;

  async function load(filter: Filter, more: boolean) {
    setBusy(true);
    setProblem(null);
    try {
      const offset = more ? shown.start + items.length : 0;
      const r = await call("show_stock", { filter, ...(supplier ? { supplier } : {}), limit: PAGE, offset });
      if (r.isError || !isStock(r.structuredContent)) return setProblem(textOf(r) || "Could not load the stock.");
      const next = r.structuredContent as StockResult;
      setView(more ? { filter, start: shown.start, result: { ...next, items: [...items, ...next.items] } } : { filter, start: 0, result: next });
    } catch (e) {
      setProblem(e instanceof Error ? e.message : "Could not load the stock.");
    } finally {
      setBusy(false);
    }
  }

  const row = (l: StockLine) => [
    <>
      {l.name}
      <span className="sku">{l.sku}</span>
    </>,
    <>
      {count(l.on_hand)} <span className="sub">{unitWord(l.on_hand, l.unit)}</span>
      {l.on_order > 0 && <span className="sku">+{count(l.on_order)} on order</span>}
      {l.in_draft > 0 && <span className="sku">{count(l.in_draft)} in a draft, not sent</span>}
    </>,
    daysLeft(l.days_of_cover, l.on_hand),
    <StatusChip status={l.status} />,
  ];

  return (
    <main>
      <h1>Stock{supplier ? `: ${supplier}` : ""}</h1>
      <p className="sub">
        {counts.products} products: {counts.out} out, {counts.low} low, {counts.slow} slow. Days left = at the last 4 weeks' selling speed.
      </p>
      <div className="filters" role="group" aria-label="Show">
        {FILTERS.map((f) => (
          <button key={f.key} type="button" aria-pressed={shown.filter === f.key} disabled={busy} onClick={() => load(f.key, false)}>
            {f.label(counts)}
          </button>
        ))}
      </div>
      {problem && <Notice text={problem} isError />}
      <DataTable
        caption="Stock per product, most urgent first"
        columns={[{ title: "Product" }, { title: "On hand", num: true }, { title: "Days left", num: true }, { title: "Status" }]}
        rows={items.map(row)}
        empty={shown.filter === "all" ? "No products yet." : "Nothing here. Good news."}
      />
      {total > shown.start + items.length && (
        <div className="row actions">
          <button type="button" onClick={() => load(shown.filter, true)} disabled={busy}>
            {busy ? "Loading…" : `Show more (${total - shown.start - items.length} left)`}
          </button>
        </div>
      )}
    </main>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <StockTable />
  </StrictMode>,
);
