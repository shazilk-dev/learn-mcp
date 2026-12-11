import { Fragment, StrictMode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { Notice } from "./shared/Notice";
import { money } from "./shared/format";
import type { OrderDetail, OrdersResult } from "./shared/types";
import { textOf, useWidget } from "./shared/useWidget";
import "./shared/theme.css";

const isOrders = (v: unknown): v is OrdersResult =>
  typeof v === "object" && v !== null && Array.isArray((v as OrdersResult).orders) && typeof (v as OrdersResult).currency === "string";
const isDetail = (v: unknown): v is OrderDetail => typeof v === "object" && v !== null && Array.isArray((v as OrderDetail).lines);

function OrdersTable() {
  const { state, connectionError, call } = useWidget("stockroom-orders-table", isOrders);
  // Pages the user moved to from inside the widget (first = the page the model asked for).
  const [pages, setPages] = useState<OrdersResult[]>([]);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [open, setOpen] = useState<Record<string, OrderDetail | "loading" | string>>({});

  // A new tool call from the model starts the table again from its first page.
  useEffect(() => {
    if (state.kind === "data") {
      setPages([state.data]);
      setOpen({});
      setProblem(null);
    }
  }, [state.kind === "data" ? state.data : null]);

  if (connectionError) return <Notice text={connectionError} isError />;
  if (state.kind === "waiting") return <Notice text="Loading orders…" />;
  if (state.kind === "message") return <Notice text={state.text} isError={state.isError} />;

  const page = pages[pages.length - 1] ?? state.data;
  // The same filters again, for the next page. The company is never sent: the server knows it from the sign-in.
  const { cursor: _old, ...filters } = state.input as Record<string, unknown>;

  async function next() {
    if (!page.next_cursor) return;
    setBusy(true);
    setProblem(null);
    try {
      const r = await call("list_orders", { ...filters, cursor: page.next_cursor });
      if (r.isError || !isOrders(r.structuredContent)) setProblem(textOf(r) || "Could not load the next page.");
      else setPages((p) => [...p, r.structuredContent as OrdersResult]);
    } catch (e) {
      setProblem(e instanceof Error ? e.message : "Could not load the next page.");
    } finally {
      setBusy(false);
    }
  }

  async function toggle(orderId: string) {
    if (open[orderId]) {
      setOpen(({ [orderId]: _gone, ...rest }) => rest);
      return;
    }
    setOpen((o) => ({ ...o, [orderId]: "loading" }));
    try {
      const r = await call("get_order", { order_number: orderId });
      setOpen((o) => ({ ...o, [orderId]: !r.isError && isDetail(r.structuredContent) ? (r.structuredContent as OrderDetail) : textOf(r) || "Could not open this order." }));
    } catch (e) {
      setOpen((o) => ({ ...o, [orderId]: e instanceof Error ? e.message : "Could not open this order." }));
    }
  }

  return (
    <main>
      <h1>Orders</h1>
      <p className="sub">
        Page {pages.length || 1}: {page.orders.length} order{page.orders.length === 1 ? "" : "s"}, {money(page.page_total, page.currency)} on this page
      </p>
      {page.orders.length === 0 ? (
        <Notice text="No orders match these filters." />
      ) : (
        <div className="table-wrap">
          <table>
            <caption className="sr-only">Orders, newest first</caption>
            <thead>
              <tr>
                <th scope="col">Order</th>
                <th scope="col">Date</th>
                <th scope="col">Customer</th>
                <th scope="col" className="num">Lines</th>
                <th scope="col" className="num">Total</th>
              </tr>
            </thead>
            <tbody>
              {page.orders.map((o) => {
                const detail = open[o.order_id];
                return (
                  <Fragment key={o.order_id}>
                    <tr>
                      <th scope="row" className="nowrap">
                        <button className="link" aria-expanded={Boolean(detail)} onClick={() => toggle(o.order_id)}>
                          {o.order_id}
                        </button>
                      </th>
                      <td className="nowrap">{o.order_date}</td>
                      {/* Customer names are data: React shows them as plain text, never as HTML. */}
                      <td className="wrap">{o.customer}</td>
                      <td className="num">{o.lines}</td>
                      <td className="num">{money(o.total, page.currency)}</td>
                    </tr>
                    {detail && (
                      <tr>
                        <td colSpan={5}>
                          {detail === "loading" ? (
                            "Loading lines…"
                          ) : typeof detail === "string" ? (
                            <Notice text={detail} isError />
                          ) : (
                            <ul>
                              {detail.lines.map((l) => (
                                <li key={l.line_no}>
                                  {l.product}: {l.quantity} × {money(l.unit_price, detail.currency)} = {money(l.line_total, detail.currency)}
                                </li>
                              ))}
                            </ul>
                          )}
                        </td>
                      </tr>
                    )}
                  </Fragment>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      {problem && <Notice text={problem} isError />}
      <div className="row" style={{ marginTop: 10 }}>
        <button disabled={busy || pages.length < 2} onClick={() => setPages((p) => p.slice(0, -1))}>
          Previous
        </button>
        <button disabled={busy || !page.next_cursor} onClick={next}>
          {busy ? "Loading…" : "Next page"}
        </button>
      </div>
    </main>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <OrdersTable />
  </StrictMode>,
);
