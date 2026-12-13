import { StrictMode, useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { DataTable } from "./library/DataTable";
import { Notice } from "./shared/Notice";
import { count, isWhatsAppLink, orderStatusLabel, rs, shortDate, units } from "./shared/format";
import { isOrder, isOrderOrAsk, type ConfirmationAsk, type Order } from "./shared/types";
import { textOf, useWidget } from "./shared/useWidget";
import "./shared/theme.css";

// The purchase-order card. Every tool that answers with an order opens it
// (get_purchase_order, submit_order, approve_order, reject_order, cancel_order,
// update_order_line, record_delivery).
//
// Buttons come ONLY from the server's `you_can`, worked out for the caller's
// role and the order's status. Hiding a button is a courtesy, not the control:
// the server checks the role again on every call (staff get a 403).
//
// Approving always needs the person to type the order number. If the chat app
// shows its own confirmation form, it does that and we get the approved order
// back. If not, the server answers "needs_confirmation" with a sealed token, and
// this card shows the box: the PERSON types the number here, never the model.

type Tool = "approve_order" | "cancel_order";
// A confirmation the card can finish itself, because it knows which tool asked.
interface Pending {
  tool: Tool;
  ask: ConfirmationAsk;
}

function OrderCard() {
  const { app, state, connectionError, call } = useWidget("stockroom-order-card", isOrderOrAsk);
  const [order, setOrder] = useState<Order | null>(null);
  const [pending, setPending] = useState<Pending | null>(null);
  const [typed, setTyped] = useState("");
  const [rejecting, setRejecting] = useState(false);
  const [reason, setReason] = useState("");
  const [note, setNote] = useState<{ text: string; isError: boolean } | null>(null);
  const busyRef = useRef(false);
  const [busy, setBusy] = useState(false);

  // A new result from the model replaces whatever the card was showing.
  useEffect(() => {
    if (state.kind !== "data") return;
    setNote(null);
    setRejecting(false);
    setTyped("");
    if (isOrder(state.data)) {
      setOrder(state.data);
      setPending(null);
      return;
    }
    // The model's own approve or cancel call is waiting for the person. The card
    // can finish it only if the host says which tool this was.
    const name = app?.getHostContext()?.toolInfo?.tool.name;
    setOrder(null);
    setPending(name === "approve_order" || name === "cancel_order" ? { tool: name, ask: state.data } : null);
  }, [state.kind === "data" ? state.data : null]);

  if (connectionError) return <Notice text={connectionError} isError />;
  if (state.kind === "waiting") return <Notice text="Opening the order…" />;
  if (state.kind === "message") return <Notice text={state.text} isError={state.isError} />;

  const po = order?.po_number ?? (typeof state.input.po_number === "string" ? state.input.po_number : "");

  // Runs one tool call at a time and shows what came back.
  async function run(tool: string, args: Record<string, unknown>, done: string) {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setNote(null);
    try {
      const r = await call(tool, args);
      const data = r.structuredContent;
      if (r.isError) return setNote({ text: textOf(r) || "Not done.", isError: true });
      if (isOrder(data)) {
        setOrder(data);
        setPending(null);
        setRejecting(false);
        setTyped("");
        setNote({ text: done, isError: false });
        return;
      }
      if (data && typeof data === "object" && (data as ConfirmationAsk).status === "needs_confirmation" && (tool === "approve_order" || tool === "cancel_order")) {
        setPending({ tool, ask: data as ConfirmationAsk });
        setTyped("");
        return;
      }
      // "cancelled" (the person said no in the app's own form) or anything else: nothing changed.
      setPending(null);
      setNote({ text: textOf(r) || "Nothing was changed.", isError: false });
    } catch (e) {
      setNote({ text: `${e instanceof Error ? e.message : "The request failed."} Ask in the chat to show ${po} again to see whether it changed.`, isError: true });
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }

  const confirm = (p: Pending) =>
    run(p.tool, { po_number: po, confirmation_token: p.ask.confirmation_token, confirm_text: typed.trim() }, p.tool === "approve_order" ? "Approved." : "Cancelled.");

  // Some hosts refuse to open links: then the address is shown to copy.
  async function openWhatsApp(url: string) {
    const result = await app?.openLink({ url }).catch(() => ({ isError: true }));
    if (!result || result.isError) setNote({ text: `Open this in WhatsApp: ${url}`, isError: false });
  }

  // The "type the number" step, when the card can finish it.
  const confirmBox = pending?.ask.status === "needs_confirmation" && pending.ask.confirmation_token && (
    <section className="notice" aria-label="Confirm">
      <p style={{ margin: "0 0 8px" }}>{pending.ask.summary}</p>
      <label htmlFor="confirm-word">
        Type <strong>{pending.ask.type_this}</strong> to confirm
      </label>
      <div className="row" style={{ marginTop: 6 }}>
        <input id="confirm-word" value={typed} maxLength={64} autoComplete="off" onChange={(e) => setTyped(e.target.value)} onKeyDown={(e) => e.key === "Enter" && confirm(pending)} />
        <button className="primary" type="button" disabled={busy || typed.trim().length === 0} onClick={() => confirm(pending)}>
          {busy ? "Saving…" : pending.tool === "approve_order" ? "Approve" : "Cancel order"}
        </button>
        <button type="button" disabled={busy} onClick={() => setPending(null)}>
          Not now
        </button>
      </div>
    </section>
  );

  // No order to draw: the model's call is waiting for the person to confirm.
  if (!order) {
    if (confirmBox) return <main><h1>{po}</h1>{confirmBox}{note && <Notice text={note.text} isError={note.isError} />}</main>;
    const ask = state.data as ConfirmationAsk;
    return <Notice text={ask.status === "cancelled" ? `Nothing was changed. ${ask.summary ?? ""}` : `${ask.summary ?? "This needs confirming."} To confirm, type ${ask.type_this ?? "the order number"} in the chat.`} live={false} />;
  }

  const o = order;
  const delivered = o.lines.some((l) => l.received || l.damaged || l.short);
  const can = o.you_can;

  return (
    <main>
      <div className="row">
        <h1 style={{ margin: 0 }}>{o.po_number}</h1>
        <span className="spacer" />
        <span className={`chip ${o.order_status === "rejected" || o.order_status === "cancelled" ? "out" : o.order_status === "submitted" ? "low" : "ok"}`}>{orderStatusLabel(o.order_status)}</span>
      </div>
      <p className="sub status-line">
        To {o.supplier}
        {o.expected_on ? ` · expected ${shortDate(o.expected_on)}` : ""}
      </p>

      <DataTable
        caption={`Lines of ${o.po_number}`}
        columns={[{ title: "Item" }, { title: "Qty", num: true }, { title: "Total", num: true }]}
        rows={o.lines.map((l) => [
          <>
            {l.name}
            <span className="sku">
              {l.sku} · {rs(l.unit_cost_rs)} per {l.unit}
              {delivered ? ` · got ${count(l.received)}${l.damaged ? `, ${count(l.damaged)} damaged` : ""}${l.short ? `, ${count(l.short)} short` : ""}` : ""}
            </span>
          </>,
          units(l.qty_ordered, l.unit),
          rs(l.line_total_rs),
        ])}
        empty="No lines yet."
      />
      <p className="row" style={{ margin: "8px 0" }}>
        <span className="spacer" />
        <span className="total">Total {rs(o.total_rs)}</span>
      </p>
      {o.note && <p className="sub">Note: {o.note}</p>}

      {o.shortage_claim && (
        <div className="notice error" role="status">
          Shortage claim: {count(o.shortage_claim.units_short)} short, {count(o.shortage_claim.units_damaged)} damaged. Claim from {o.supplier} by{" "}
          <strong>{shortDate(o.shortage_claim.claim_by)}</strong>.{o.shortage_claim.return_terms ? ` Terms: ${o.shortage_claim.return_terms}` : ""}
        </div>
      )}

      <h2 style={{ marginTop: 12 }}>Timeline</h2>
      <ol className="timeline">
        {o.timeline.map((t, i) => (
          <li key={`${t.step}-${i}`}>
            {t.step[0]!.toUpperCase() + t.step.slice(1)} by {t.by}, {shortDate(t.at)}
            {t.reason ? <span className="sku">Reason: {t.reason}</span> : null}
          </li>
        ))}
      </ol>

      {o.whatsapp_link && (
        <div className="row actions">
          {isWhatsAppLink(o.whatsapp_link) ? (
            <>
              <button className="primary" type="button" onClick={() => openWhatsApp(o.whatsapp_link!)}>
                Send on WhatsApp
              </button>
              <span className="sub" style={{ margin: 0 }}>Opens WhatsApp with the order typed in. Check it, then press send.</span>
            </>
          ) : (
            // Not a wa.me link: shown as text, never opened.
            <span className="sub">Order message: {o.whatsapp_link}</span>
          )}
        </div>
      )}

      {confirmBox}

      {(can.approve || can.reject) && !pending && (
        <div className="actions">
          {!rejecting ? (
            <div className="row">
              {can.approve && (
                <button className="primary" type="button" disabled={busy} onClick={() => run("approve_order", { po_number: o.po_number }, "Approved.")}>
                  {busy ? "Working…" : "Approve"}
                </button>
              )}
              {can.reject && (
                <button className="danger" type="button" disabled={busy} onClick={() => setRejecting(true)}>
                  Reject
                </button>
              )}
            </div>
          ) : (
            <div>
              <label htmlFor="reason">Why reject it? (the person who made it will see this)</label>
              <input id="reason" value={reason} maxLength={300} onChange={(e) => setReason(e.target.value)} style={{ width: "100%", marginTop: 4 }} placeholder="For example: tea is overstocked, order half" />
              <div className="row" style={{ marginTop: 6 }}>
                <button className="danger" type="button" disabled={busy || reason.trim().length < 3} onClick={() => run("reject_order", { po_number: o.po_number, reason: reason.trim() }, "Rejected.")}>
                  {busy ? "Working…" : "Reject order"}
                </button>
                <button type="button" disabled={busy} onClick={() => setRejecting(false)}>
                  Back
                </button>
              </div>
            </div>
          )}
        </div>
      )}
      {o.order_status === "submitted" && !can.approve && !can.reject && <p className="sub">Waiting for a manager or the owner to approve.</p>}
      {o.order_status === "submitted" && can.reject && !can.approve && <p className="sub">This is above the approval limit: only the owner can approve it.</p>}

      {note && <Notice text={note.text} isError={note.isError} />}
    </main>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <OrderCard />
  </StrictMode>,
);
