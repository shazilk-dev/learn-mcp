import { StrictMode, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { Notice } from "./shared/Notice";
import { money, parseQuantity } from "./shared/format";
import type { FormLookup, OrderDetail } from "./shared/types";
import { textOf, useWidget } from "./shared/useWidget";
import "./shared/theme.css";

// open_order_form returns { form: "order" }: it creates nothing, it only opens this screen.
const isForm = (v: unknown): v is { form: string } => typeof v === "object" && v !== null && (v as { form?: unknown }).form === "order";
const isLookup = (v: unknown): v is FormLookup =>
  typeof v === "object" && v !== null && Array.isArray((v as FormLookup).customers) && Array.isArray((v as FormLookup).products);
const isOrder = (v: unknown): v is OrderDetail => typeof v === "object" && v !== null && Array.isArray((v as OrderDetail).lines);

interface Line {
  product_id: number;
  name: string;
  quantity: number;
}

function OrderForm() {
  const { state, connectionError, call } = useWidget("stockroom-order-form", isForm);
  const [text, setText] = useState("");
  const [found, setFound] = useState<FormLookup | null>(null);
  const [customer, setCustomer] = useState<{ id: number; name: string } | null>(null);
  const [lines, setLines] = useState<Line[]>([]);
  const [qty, setQty] = useState<Record<number, string>>({});
  const [searching, setSearching] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [created, setCreated] = useState<OrderDetail | null>(null);
  // A ref, not state: two quick clicks must not both pass the check before React re-renders.
  const sending = useRef(false);
  const [sendingUi, setSendingUi] = useState(false);

  if (connectionError) return <Notice text={connectionError} isError />;
  if (state.kind === "waiting") return <Notice text="Opening the order form…" />;
  if (state.kind === "message") return <Notice text={state.text} isError={state.isError} />;

  // No <form>: the host's sandbox may block native form submission, so a plain button and the Enter key do the work.
  async function search() {
    const q = text.trim();
    if (q.length < 2) return setMessage("Type at least 2 letters of a customer or product name.");
    setSearching(true);
    setMessage(null);
    try {
      const r = await call("find_customers_and_products", { text: q });
      if (r.isError || !isLookup(r.structuredContent)) setMessage(textOf(r) || "The search failed.");
      else setFound(r.structuredContent as FormLookup);
    } catch (err) {
      setMessage(err instanceof Error ? err.message : "The search failed.");
    } finally {
      setSearching(false);
    }
  }

  function addProduct(p: FormLookup["products"][number]) {
    const n = parseQuantity(qty[p.id] ?? "1");
    if (n === null) return setMessage("Quantity must be a whole number from 1 to 10,000.");
    setMessage(null);
    // One line per product: adding it again adds the quantities together.
    setLines((ls) => {
      const have = ls.find((l) => l.product_id === p.id);
      if (!have) return [...ls, { product_id: p.id, name: p.name, quantity: n }];
      return ls.map((l) => (l.product_id === p.id ? { ...l, quantity: Math.min(10_000, l.quantity + n) } : l));
    });
  }

  async function submit() {
    if (sending.current || !customer || lines.length === 0) return;
    sending.current = true;
    setSendingUi(true);
    setMessage(null);
    try {
      // Only ids and quantities go out. Prices are the server's, and the company is whoever signed in.
      const r = await call("create_order", {
        customer_id: customer.id,
        lines: lines.map((l) => ({ product_id: l.product_id, quantity: l.quantity })),
      });
      if (r.isError || !isOrder(r.structuredContent)) {
        setMessage(textOf(r) || "The order was not created.");
        sending.current = false; // the server said no, so a corrected retry is safe
      } else {
        setCreated(r.structuredContent as OrderDetail);
      }
    } catch (err) {
      // We don't know if it was saved. Do NOT unlock silently: a retry could create a second order.
      setMessage(`${err instanceof Error ? err.message : "The request failed."} Check the orders list before sending again, so the order is not created twice.`);
    } finally {
      setSendingUi(false);
    }
  }

  function startOver() {
    sending.current = false;
    setCreated(null);
    setLines([]);
    setCustomer(null);
    setFound(null);
    setQty({});
    setText("");
    setMessage(null);
  }

  if (created) {
    return (
      <main>
        <h1>Order created</h1>
        <div className="notice ok" role="status">
          {created.order_id} for {created.customer}: {created.lines.length} line{created.lines.length === 1 ? "" : "s"}, total {money(created.total, created.currency)}.
        </div>
        <div className="row" style={{ marginTop: 10 }}>
          <button onClick={startOver}>New order</button>
        </div>
      </main>
    );
  }

  return (
    <main>
      <h1>New sales order</h1>
      <p className="sub">Find the customer and products, add the quantities, then create the order. Prices are the current list prices.</p>
      <div className="row" role="search">
        <label className="sr-only" htmlFor="q">Customer or product name</label>
        <input id="q" value={text} onChange={(e) => setText(e.target.value)} placeholder="Customer or product, e.g. Khyber or basmati" maxLength={60} onKeyDown={(e) => e.key === "Enter" && search()} style={{ flex: 1, minWidth: 180 }} />
        <button type="button" onClick={search} disabled={searching}>{searching ? "Searching…" : "Search"}</button>
      </div>
      {message && <Notice text={message} isError />}

      {found && (
        <div style={{ marginTop: 10 }}>
          <h2 style={{ fontSize: 14, margin: "8px 0 4px" }}>Customers</h2>
          {found.customers.length === 0 ? (
            <p className="sub">No customer matches.</p>
          ) : (
            <ul style={{ listStyle: "none", padding: 0, margin: 0 }}>
              {found.customers.map((c) => (
                <li key={c.id}>
                  <label>
                    <input type="radio" name="customer" checked={customer?.id === c.id} onChange={() => setCustomer({ id: c.id, name: c.name })} /> {c.name}
                    {c.city ? ` (${c.city})` : ""}
                  </label>
                </li>
              ))}
            </ul>
          )}
          <h2 style={{ fontSize: 14, margin: "10px 0 4px" }}>Products</h2>
          {found.products.length === 0 ? (
            <p className="sub">No product matches.</p>
          ) : (
            <div className="table-wrap">
              <table>
                <caption className="sr-only">Matching products</caption>
                <tbody>
                  {found.products.map((p) => (
                    <tr key={p.id}>
                      <th scope="row">{p.name}</th>
                      <td className="num">{p.list_price !== undefined ? p.list_price.toLocaleString("en") : ""}</td>
                      <td>
                        <label className="sr-only" htmlFor={`qty-${p.id}`}>Quantity of {p.name}</label>
                        <input id={`qty-${p.id}`} inputMode="numeric" value={qty[p.id] ?? "1"} onChange={(e) => setQty((q) => ({ ...q, [p.id]: e.target.value }))} style={{ width: 70 }} />
                      </td>
                      <td>
                        <button type="button" onClick={() => addProduct(p)}>Add</button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      <h2 style={{ fontSize: 14, margin: "12px 0 4px" }}>This order</h2>
      <p className="sub">Customer: {customer ? customer.name : "not chosen yet"}</p>
      {lines.length === 0 ? (
        <p className="sub">No lines yet.</p>
      ) : (
        <ul>
          {lines.map((l) => (
            <li key={l.product_id}>
              {l.name} × {l.quantity}{" "}
              <button className="link" type="button" onClick={() => setLines((ls) => ls.filter((x) => x.product_id !== l.product_id))}>
                remove
              </button>
            </li>
          ))}
        </ul>
      )}
      <div className="row" style={{ marginTop: 10 }}>
        <button className="primary" onClick={submit} disabled={sendingUi || !customer || lines.length === 0}>
          {sendingUi ? "Creating…" : "Create order"}
        </button>
        <span className="sub" style={{ margin: 0 }}>Clicking this saves the order.</span>
      </div>
    </main>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <OrderForm />
  </StrictMode>,
);
