import { StrictMode, useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { StatusChip } from "./library/StatusChip";
import { Notice } from "./shared/Notice";
import { count, daysLeft, parseQuantity, rs, units, unitWord } from "./shared/format";
import { isAdded, isReorder, type AddedResult, type ReorderLine } from "./shared/types";
import { textOf, useWidget } from "./shared/useWidget";
import "./shared/theme.css";

// The reorder form (suggest_reorder). It shows the suggested quantities in
// boxes the user can change, then ONE tap sends the chosen lines to
// add_to_order. Nothing is ordered from a supplier here: add_to_order only
// fills draft orders, which still need submit and a manager's approval.
// Only skus and quantities go out; prices come from the server.

// A line can be ordered only if it has a supplier price (otherwise add_to_order would refuse it).
const orderable = (l: ReorderLine) => l.unit_cost_rs !== undefined && l.supplier !== undefined;

function ReorderForm() {
  const { app, state, connectionError, call } = useWidget("stockroom-reorder-form", isReorder);
  const [qty, setQty] = useState<Record<string, string>>({});
  const [chosen, setChosen] = useState<Record<string, boolean>>({});
  const [problem, setProblem] = useState<string | null>(null);
  const [added, setAdded] = useState<AddedResult | null>(null);
  // A ref, not state: two quick taps must not both pass the check before React re-renders.
  const sending = useRef(false);
  const [sendingUi, setSendingUi] = useState(false);

  // A new suggestion from the model fills the boxes again.
  useEffect(() => {
    if (state.kind !== "data") return;
    const lines = state.data.reorder.filter((l) => l.suggested_qty > 0);
    setQty(Object.fromEntries(lines.map((l) => [l.sku, String(l.suggested_qty)])));
    setChosen(Object.fromEntries(lines.map((l) => [l.sku, orderable(l)])));
    setAdded(null);
    setProblem(null);
    sending.current = false;
  }, [state.kind === "data" ? state.data : null]);

  if (connectionError) return <Notice text={connectionError} isError />;
  if (state.kind === "waiting") return <Notice text="Working out what to order…" />;
  if (state.kind === "message") return <Notice text={state.text} isError={state.isError} />;

  const supplier = typeof state.input.supplier === "string" ? state.input.supplier : undefined;
  const toOrder = state.data.reorder.filter((l) => l.suggested_qty > 0);
  const onOrder = state.data.reorder.filter((l) => l.suggested_qty === 0);
  const picked = toOrder.filter((l) => chosen[l.sku]);
  const bad = picked.filter((l) => parseQuantity(qty[l.sku] ?? "") === null);
  const total = picked.reduce((sum, l) => sum + (parseQuantity(qty[l.sku] ?? "") ?? 0) * (l.unit_cost_rs ?? 0), 0);

  async function addToOrder() {
    if (sending.current || picked.length === 0 || bad.length > 0) return;
    sending.current = true;
    setSendingUi(true);
    setProblem(null);
    try {
      const items = picked.map((l) => ({ sku: l.sku, qty: parseQuantity(qty[l.sku]!)! }));
      const r = await call("add_to_order", { items, ...(supplier ? { supplier } : {}) });
      if (r.isError || !isAdded(r.structuredContent)) {
        // The server said no and saved nothing (all or nothing), so a corrected retry is safe.
        setProblem(textOf(r) || "Nothing was added.");
        sending.current = false;
        return;
      }
      const result = r.structuredContent as AddedResult;
      setAdded(result);
      // Tell the model what the user did here, so the chat can carry on from it.
      const summary = result.orders.map((o) => `${o.po_number} (${o.supplier}, ${o.added.length} item(s), draft total ${rs(o.total_rs)})`).join("; ");
      await app?.updateModelContext({ content: [{ type: "text", text: `From the reorder form, the user added items to draft order(s): ${summary}. They are drafts: not submitted yet. Do not add these items again with add_to_order.` }] }).catch(() => {});
    } catch (err) {
      // We don't know if it was saved. Do NOT unlock: a second tap could add everything twice.
      setProblem(`${err instanceof Error ? err.message : "The request failed."} Ask in the chat to show the draft orders before trying again, so nothing is added twice.`);
    } finally {
      setSendingUi(false);
    }
  }

  if (added) {
    return (
      <main>
        <h1>Added to draft orders</h1>
        {added.orders.map((o) => (
          <div key={o.po_number} className="notice ok" role="status" style={{ marginBottom: 8 }}>
            {o.created ? "Started" : "Added to"} draft <strong>{o.po_number}</strong> for {o.supplier}: {o.added.length} item{o.added.length === 1 ? "" : "s"}. Draft total {rs(o.total_rs)}.
          </div>
        ))}
        <p className="sub">Nothing is sent to the supplier yet. Next: submit each draft for approval, for example "submit {added.orders[0]?.po_number}".</p>
      </main>
    );
  }

  return (
    <main>
      <h1>What to order{supplier ? `: ${supplier}` : ""}</h1>
      <p className="sub">Suggested quantities cover the delivery time plus two weeks. Change any number, untick what you don't want, then add.</p>
      {toOrder.length === 0 ? (
        <Notice text="Nothing needs ordering right now." live={false} />
      ) : (
        <div className="table-wrap">
          <table>
            <caption className="sr-only">Suggested order lines</caption>
            <thead>
              <tr>
                <th scope="col">Product</th>
                <th scope="col" className="num">Order</th>
                <th scope="col" className="num hide-sm">Cost</th>
              </tr>
            </thead>
            <tbody>
              {toOrder.map((l) => {
                const n = parseQuantity(qty[l.sku] ?? "");
                const id = `q-${l.sku}`;
                return (
                  <tr key={l.sku}>
                    <th scope="row" className="wrap">
                      <label>
                        <input type="checkbox" checked={!!chosen[l.sku]} disabled={!orderable(l)} onChange={(e) => setChosen((c) => ({ ...c, [l.sku]: e.target.checked }))} />{" "}
                        {l.name}
                      </label>{" "}
                      <StatusChip status={l.status} />
                      <span className="sku">
                        {units(l.on_hand, l.unit)} left, {daysLeft(l.days_of_cover, l.on_hand)}
                        {l.supplier ? ` · ${l.supplier}` : ""}
                        {l.pack_size > 1 ? ` · packs of ${l.pack_size}` : ""}
                      </span>
                      {!orderable(l) && <span className="tag">No supplier price yet: add one first.</span>}
                    </th>
                    <td className="num">
                      <label className="sr-only" htmlFor={id}>Quantity of {l.name}</label>
                      <input
                        id={id}
                        className="qty"
                        inputMode="numeric"
                        value={qty[l.sku] ?? ""}
                        disabled={!chosen[l.sku]}
                        aria-invalid={chosen[l.sku] && n === null}
                        onChange={(e) => setQty((q) => ({ ...q, [l.sku]: e.target.value }))}
                      />
                      <span className="sku">{unitWord(n ?? 2, l.unit)}</span>
                    </td>
                    <td className="num hide-sm">{n !== null && l.unit_cost_rs !== undefined ? rs(n * l.unit_cost_rs) : "–"}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      {bad.length > 0 && <Notice text={`Check the quantity for: ${bad.map((l) => l.name).join(", ")}. Use a whole number of at least 1.`} isError />}
      {problem && <Notice text={problem} isError />}
      {toOrder.length > 0 && (
        <div className="row actions">
          <button className="primary" type="button" onClick={addToOrder} disabled={sendingUi || picked.length === 0 || bad.length > 0}>
            {sendingUi ? "Adding…" : `Add ${picked.length} to order`}
          </button>
          <span className="total">About {rs(total)}</span>
        </div>
      )}
      {onOrder.length > 0 && (
        <details>
          <summary>Low, but already covered ({onOrder.length})</summary>
          <ul>
            {onOrder.map((l) => (
              <li key={l.sku}>
                {l.name}: {units(l.on_hand, l.unit)} left{l.on_order > 0 ? `, ${count(l.on_order)} on order` : ""}{l.in_draft > 0 ? `, ${count(l.in_draft)} in a draft that is not sent yet` : ""}
              </li>
            ))}
          </ul>
        </details>
      )}
      {state.data.slow.length > 0 && (
        <details>
          <summary>Don't reorder: slow sellers ({state.data.slow.length})</summary>
          <ul>
            {state.data.slow.map((l) => (
              <li key={l.sku}>
                {l.name}: {units(l.on_hand, l.unit)}. {l.advice}
              </li>
            ))}
          </ul>
        </details>
      )}
    </main>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <ReorderForm />
  </StrictMode>,
);
