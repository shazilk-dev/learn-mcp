import { notFound, ToolProblem, type Query, type Row } from "./db";
import { normalizePo, normalizeSku, repeatedSkus } from "./inputs";
import { paisaToRs, toNumber } from "./money";
import { productsBySku, likePattern } from "./stock";
import { poRunId, type TenantContext } from "./tenant";
import { orderMessage, whatsappLink } from "./whatsapp";

// ---------------------------------------------------------------------------
// PURCHASE ORDERS: draft -> submitted -> approved -> (partly) received, or
// rejected / cancelled (migration 0005 refuses any other move, and any change
// to an order's lines once it has left draft).
//
// Each function runs inside ONE forTenant transaction for the caller's company
// and locks the order row (FOR UPDATE) before changing it, so two people acting
// on the same order at once take turns, and the second one sees the first
// one's result. Every statement filters on org_id = $1.
//
// Who may do what (approve, reject, cancel: managers and the owner) is checked
// by guard.ts from src/tool-policy.ts before any of this runs. The one rule that
// depends on the ORDER (above the approval limit only the owner may approve) is
// checked here, against the settings in the same transaction.
// ---------------------------------------------------------------------------

type Who = Pick<TenantContext, "orgId" | "userId" | "role">;

export type OrderStatus = "draft" | "submitted" | "approved" | "rejected" | "partially_received" | "received" | "cancelled";
export const OPEN_STATUSES: OrderStatus[] = ["draft", "submitted", "approved", "partially_received"];

// ---- Suppliers ---------------------------------------------------------------

export interface SupplierRef {
  id: number;
  name: string;
  whatsapp: string;
  leadTimeDays: number;
  returnWindowDays: number;
  returnTerms: string;
}

const toSupplier = (r: Row): SupplierRef => ({
  id: toNumber(r.id),
  name: String(r.name),
  whatsapp: String(r.whatsapp),
  leadTimeDays: toNumber(r.lead_time_days),
  returnWindowDays: toNumber(r.return_window_days),
  returnTerms: String(r.return_terms ?? ""),
});

// A supplier by name: the exact name (any case) first, otherwise a UNIQUE part
// of it ("Al-Madina" finds "Al-Madina Traders"). Two matches: ask which one,
// never guess, because the wrong supplier would get the order.
export async function findSupplier(query: Query, who: Pick<Who, "orgId">, name: string): Promise<SupplierRef> {
  const cols = "id, name, whatsapp, lead_time_days, return_window_days, return_terms";
  const exact = await query(`SELECT ${cols} FROM suppliers WHERE org_id = $1 AND lower(name) = lower($2) AND active`, [who.orgId, name.trim()]);
  if (exact[0]) return toSupplier(exact[0]);
  const like = await query(`SELECT ${cols} FROM suppliers WHERE org_id = $1 AND name ILIKE $2 AND active ORDER BY name LIMIT 6`, [who.orgId, likePattern(name.trim())]);
  if (like.length === 1) return toSupplier(like[0]!);
  if (like.length > 1) throw new ToolProblem(`More than one supplier matches "${name}": ${like.map((r) => r.name).join(", ")}. Say which one.`);
  throw notFound("supplier named", `"${name}"`, "get_supplier_terms (with no name, it lists every supplier)");
}

// ---- Reading orders ----------------------------------------------------------

interface OrderHead {
  id: number;
  poNumber: string;
  status: OrderStatus;
  supplier: SupplierRef;
  note: string;
  createdBy: string;
  createdAt: string;
  submittedBy?: string;
  submittedAt?: string;
  approvedBy?: string;
  approvedAt?: string;
  rejectedBy?: string;
  rejectedAt?: string;
  rejectReason?: string;
  cancelledBy?: string;
  cancelledAt?: string;
  cancelReason?: string;
  expectedOn?: string;
}

const iso = (v: unknown) => (v ? new Date(v as string).toISOString() : undefined);
const opt = <K extends string>(key: K, v: unknown): Partial<Record<K, string>> => (v === null || v === undefined ? {} : ({ [key]: String(v) } as Record<K, string>));

// The order and its supplier. `lock`: FOR UPDATE OF po, held until the
// transaction ends. Not found looks the same whether the number doesn't exist
// or is another company's (row-level security hides those): no leak.
async function orderHead(query: Query, who: Pick<Who, "orgId">, rawPo: string, lock: boolean): Promise<OrderHead> {
  const po = normalizePo(rawPo);
  const [r] = await query(
    `SELECT po.id, po.po_number, po.status, po.note, po.created_by, po.created_at, po.submitted_by, po.submitted_at,
            po.approved_by, po.approved_at, po.rejected_by, po.rejected_at, po.reject_reason,
            po.cancelled_by, po.cancelled_at, po.cancel_reason, to_char(po.expected_on, 'YYYY-MM-DD') AS expected_on,
            s.id AS supplier_id, s.name, s.whatsapp, s.lead_time_days, s.return_window_days, s.return_terms
     FROM purchase_orders po
     JOIN suppliers s ON s.org_id = po.org_id AND s.id = po.supplier_id
     WHERE po.org_id = $1 AND po.po_number = $2${lock ? "\n     FOR UPDATE OF po" : ""}`,
    [who.orgId, po],
  );
  if (!r) throw notFound("purchase order", po, "list_purchase_orders");
  return {
    id: toNumber(r.id),
    poNumber: String(r.po_number),
    status: r.status as OrderStatus,
    supplier: toSupplier({ ...r, id: r.supplier_id }),
    note: String(r.note ?? ""),
    createdBy: String(r.created_by),
    createdAt: iso(r.created_at)!,
    ...opt("submittedBy", r.submitted_by),
    ...opt("submittedAt", iso(r.submitted_at)),
    ...opt("approvedBy", r.approved_by),
    ...opt("approvedAt", iso(r.approved_at)),
    ...opt("rejectedBy", r.rejected_by),
    ...opt("rejectedAt", iso(r.rejected_at)),
    ...opt("rejectReason", r.reject_reason),
    ...opt("cancelledBy", r.cancelled_by),
    ...opt("cancelledAt", iso(r.cancelled_at)),
    ...opt("cancelReason", r.cancel_reason),
    ...opt("expectedOn", r.expected_on),
  };
}

export interface OrderLine {
  productId: number;
  sku: string;
  name: string;
  unit: string;
  qtyOrdered: number;
  unitCostRs: number;
  lineTotalRs: number;
  received: number;
  damaged: number;
  short: number;
}

// The lines, with what has arrived so far. "Received" is not stored on the
// line (3NF): it is the sum of the delivery lines, so it can't disagree.
async function orderLines(query: Query, who: Pick<Who, "orgId">, poId: number): Promise<OrderLine[]> {
  const rows = await query(
    `SELECT l.product_id, p.sku, p.name, p.unit, l.qty_ordered, l.unit_cost_paisa::text AS unit_cost_paisa,
            (l.qty_ordered * l.unit_cost_paisa)::text AS line_paisa,
            coalesce(d.received, 0) AS received, coalesce(d.damaged, 0) AS damaged, coalesce(d.short, 0) AS short
     FROM purchase_order_lines l
     JOIN products p ON p.org_id = l.org_id AND p.id = l.product_id
     LEFT JOIN (
       SELECT dl.product_id, sum(dl.qty_received)::int AS received, sum(dl.qty_damaged)::int AS damaged, sum(dl.qty_short)::int AS short
       FROM delivery_lines dl
       JOIN deliveries dv ON dv.org_id = dl.org_id AND dv.id = dl.delivery_id
       WHERE dl.org_id = $1 AND dv.po_id = $2
       GROUP BY dl.product_id
     ) d ON d.product_id = l.product_id
     WHERE l.org_id = $1 AND l.po_id = $2
     ORDER BY p.name, p.id`,
    [who.orgId, poId],
  );
  return rows.map((r) => ({
    productId: toNumber(r.product_id),
    sku: String(r.sku),
    name: String(r.name),
    unit: String(r.unit),
    qtyOrdered: toNumber(r.qty_ordered),
    unitCostRs: paisaToRs(r.unit_cost_paisa),
    lineTotalRs: paisaToRs(r.line_paisa),
    received: toNumber(r.received),
    damaged: toNumber(r.damaged),
    short: toNumber(r.short),
  }));
}

const totalOf = (lines: OrderLine[]) => Math.round(lines.reduce((sum, l) => sum + l.lineTotalRs * 100, 0)) / 100;

export interface OrderView {
  po_number: string;
  status: OrderStatus;
  supplier: string;
  supplier_whatsapp: string;
  note: string;
  total_rs: number;
  expected_on?: string;
  lines: { sku: string; name: string; unit: string; qty_ordered: number; unit_cost_rs: number; line_total_rs: number; received: number; damaged: number; short: number }[];
  // Who did each step, as user ids (the tool turns them into names).
  timeline: { step: "created" | "submitted" | "approved" | "rejected" | "cancelled"; at: string; by: string; reason?: string }[];
  // Only once approved: the link a person taps to send the order on WhatsApp.
  whatsapp_link?: string;
}

function view(head: OrderHead, lines: OrderLine[]): OrderView {
  const total = totalOf(lines);
  const timeline: OrderView["timeline"] = [{ step: "created", at: head.createdAt, by: head.createdBy }];
  if (head.submittedAt) timeline.push({ step: "submitted", at: head.submittedAt, by: head.submittedBy! });
  if (head.approvedAt) timeline.push({ step: "approved", at: head.approvedAt, by: head.approvedBy! });
  if (head.rejectedAt) timeline.push({ step: "rejected", at: head.rejectedAt, by: head.rejectedBy!, ...(head.rejectReason ? { reason: head.rejectReason } : {}) });
  if (head.cancelledAt) timeline.push({ step: "cancelled", at: head.cancelledAt, by: head.cancelledBy!, ...(head.cancelReason ? { reason: head.cancelReason } : {}) });
  const sendable = head.status === "approved" || head.status === "partially_received";
  const link = sendable
    ? whatsappLink(head.supplier.whatsapp, orderMessage({ poNumber: head.poNumber, lines: lines.map((l) => ({ name: l.name, unit: l.unit, qty: l.qtyOrdered })), totalRs: total, ...(head.expectedOn ? { expectedOn: head.expectedOn } : {}) }))
    : null;
  return {
    po_number: head.poNumber,
    status: head.status,
    supplier: head.supplier.name,
    supplier_whatsapp: head.supplier.whatsapp,
    note: head.note,
    total_rs: total,
    ...(head.expectedOn ? { expected_on: head.expectedOn } : {}),
    lines: lines.map((l) => ({
      sku: l.sku,
      name: l.name,
      unit: l.unit,
      qty_ordered: l.qtyOrdered,
      unit_cost_rs: l.unitCostRs,
      line_total_rs: l.lineTotalRs,
      received: l.received,
      damaged: l.damaged,
      short: l.short,
    })),
    timeline,
    ...(link ? { whatsapp_link: link } : {}),
  };
}

export async function getOrder(query: Query, who: Pick<Who, "orgId">, po: string): Promise<OrderView> {
  const head = await orderHead(query, who, po, false);
  return view(head, await orderLines(query, who, head.id));
}

export async function listOrders(
  query: Query,
  who: Pick<Who, "orgId">,
  filter: { status: "open" | "all" | OrderStatus; supplierId?: number; limit: number; offset: number },
) {
  const rows = await query(
    `SELECT po.po_number, po.status, s.name AS supplier, po.created_at, to_char(po.expected_on, 'YYYY-MM-DD') AS expected_on,
            count(l.product_id)::int AS lines, coalesce(sum(l.qty_ordered * l.unit_cost_paisa), 0)::text AS total_paisa,
            count(*) OVER ()::int AS total_count
     FROM purchase_orders po
     JOIN suppliers s ON s.org_id = po.org_id AND s.id = po.supplier_id
     LEFT JOIN purchase_order_lines l ON l.org_id = po.org_id AND l.po_id = po.id
     WHERE po.org_id = $1
       AND ($2 = 'all' OR po.status = $2 OR ($2 = 'open' AND po.status IN ('draft', 'submitted', 'approved', 'partially_received')))
       AND ($3::bigint IS NULL OR po.supplier_id = $3)
     GROUP BY po.org_id, po.id, s.name
     ORDER BY po.created_at DESC, po.id DESC
     LIMIT $4 OFFSET $5`,
    [who.orgId, filter.status, filter.supplierId ?? null, filter.limit, filter.offset],
  );
  return {
    total: toNumber(rows[0]?.total_count),
    orders: rows.map((r) => ({
      po_number: String(r.po_number),
      status: r.status as OrderStatus,
      supplier: String(r.supplier),
      created_at: iso(r.created_at)!,
      ...(r.expected_on ? { expected_on: String(r.expected_on) } : {}),
      lines: toNumber(r.lines),
      total_rs: paisaToRs(r.total_paisa),
    })),
  };
}

// ---- Building a draft --------------------------------------------------------

export interface AddLine {
  sku: string;
  qty: number;
}

export interface AddedOrder {
  po_number: string;
  supplier: string;
  created: boolean; // a new draft was started
  // on_draft = what the draft holds of this product AFTER the add. It is bigger than
  // qty when the product was already on the draft (the add is added on top), so
  // the model and the person can see a double add at once.
  added: { sku: string; name: string; qty: number; on_draft: number; unit_cost_rs: number }[];
  total_rs: number;
}

// The supplier's open draft, or a new one. One open draft per supplier (a
// unique index in 0005), so two people adding at once end up in the SAME
// draft. A new number comes from order_counters with one UPDATE that locks the
// company's counter until the transaction ends, so numbers never repeat.
async function openDraft(query: Query, who: Who, supplierId: number): Promise<{ id: number; poNumber: string; created: boolean }> {
  const select = () => query("SELECT id, po_number FROM purchase_orders WHERE org_id = $1 AND supplier_id = $2 AND status = 'draft' FOR UPDATE", [who.orgId, supplierId]);
  const [existing] = await select();
  if (existing) return { id: toNumber(existing.id), poNumber: String(existing.po_number), created: false };
  const [counter] = await query(
    "INSERT INTO order_counters (org_id, next_no) VALUES ($1, 2) ON CONFLICT (org_id) DO UPDATE SET next_no = order_counters.next_no + 1 RETURNING next_no - 1 AS n",
    [who.orgId],
  );
  const poNumber = `PO-${String(toNumber(counter!.n)).padStart(4, "0")}`;
  const [made] = await query(
    "INSERT INTO purchase_orders (org_id, po_number, supplier_id, created_by) VALUES ($1, $2, $3, $4) ON CONFLICT (org_id, supplier_id) WHERE status = 'draft' DO NOTHING RETURNING id, po_number",
    [who.orgId, poNumber, supplierId, who.userId],
  );
  if (made) return { id: toNumber(made.id), poNumber: String(made.po_number), created: true };
  // Someone else started this supplier's draft a moment ago: use theirs.
  const [theirs] = await select();
  if (!theirs) throw new ToolProblem("The draft order could not be started. Please try again.");
  return { id: toNumber(theirs.id), poNumber: String(theirs.po_number), created: false };
}

// Adds many items in one call, ALL OR NOTHING. Each item goes to the named
// supplier, or (no supplier given) to its preferred supplier, so one call from
// the reorder form can fill several suppliers' drafts. Adding a product that is
// already on the draft adds to its quantity; the price is the supplier's
// current one.
export async function addToOrder(query: Query, who: Who, items: AddLine[], supplierName?: string): Promise<AddedOrder[]> {
  const problems: string[] = repeatedSkus(items.map((i) => i.sku)).map((s) => `${s}: listed more than once (put the total on one line)`);
  const named = supplierName ? await findSupplier(query, who, supplierName) : undefined;
  const products = await productsBySku(query, who, items.map((i) => i.sku), false);
  const ids = [...products.values()].map((p) => p.id);
  const offers = await query(
    `SELECT sp.product_id, sp.supplier_id, s.name AS supplier, sp.unit_cost_paisa::text AS unit_cost_paisa
     FROM supplier_products sp
     JOIN suppliers s ON s.org_id = sp.org_id AND s.id = sp.supplier_id
     WHERE sp.org_id = $1 AND sp.product_id = ANY($2::bigint[]) AND s.active
       AND (CASE WHEN $3::bigint IS NULL THEN sp.preferred ELSE sp.supplier_id = $3 END)`,
    [who.orgId, ids, named?.id ?? null],
  );
  const offerFor = new Map(offers.map((o) => [toNumber(o.product_id), o]));

  const bySupplier = new Map<number, { name: string; lines: { productId: number; sku: string; name: string; qty: number; costPaisa: number }[] }>();
  for (const item of items) {
    const skuText = normalizeSku(item.sku);
    const product = products.get(skuText);
    if (!product) {
      problems.push(`${skuText}: no such product in your shop (look it up with find_products)`);
      continue;
    }
    if (!product.active) {
      problems.push(`${skuText} (${product.name}): switched off, so it can't be ordered (a manager can switch it on with save_product)`);
      continue;
    }
    const offer = offerFor.get(product.id);
    if (!offer) {
      problems.push(
        named
          ? `${skuText} (${product.name}): ${named.name} has no price for it (add one with save_product or import_price_list, or order it from another supplier)`
          : `${skuText} (${product.name}): no preferred supplier, so say which supplier to order it from`,
      );
      continue;
    }
    const supplierId = toNumber(offer.supplier_id);
    const group = bySupplier.get(supplierId) ?? { name: String(offer.supplier), lines: [] };
    group.lines.push({ productId: product.id, sku: product.sku, name: product.name, qty: item.qty, costPaisa: toNumber(offer.unit_cost_paisa) });
    bySupplier.set(supplierId, group);
  }
  if (problems.length) throw new ToolProblem(`Nothing was added. Fix these lines and send all of them again:\n- ${[...new Set(problems)].join("\n- ")}`);

  const result: AddedOrder[] = [];
  // Suppliers in id order, so two calls lock drafts in the same order.
  for (const [supplierId, group] of [...bySupplier.entries()].sort(([a], [b]) => a - b)) {
    const draft = await openDraft(query, who, supplierId);
    await query(
      `INSERT INTO purchase_order_lines (org_id, po_id, product_id, qty_ordered, unit_cost_paisa)
       SELECT $1, $2, x.product_id, x.qty, x.cost
       FROM unnest($3::bigint[], $4::int[], $5::bigint[]) AS x(product_id, qty, cost)
       ON CONFLICT (org_id, po_id, product_id)
       DO UPDATE SET qty_ordered = purchase_order_lines.qty_ordered + EXCLUDED.qty_ordered, unit_cost_paisa = EXCLUDED.unit_cost_paisa`,
      [who.orgId, draft.id, group.lines.map((l) => l.productId), group.lines.map((l) => l.qty), group.lines.map((l) => l.costPaisa)],
    );
    const lines = await orderLines(query, who, draft.id);
    result.push({
      po_number: draft.poNumber,
      supplier: group.name,
      created: draft.created,
      added: group.lines.map((l) => ({
        sku: l.sku,
        name: l.name,
        qty: l.qty,
        on_draft: lines.find((x) => x.sku === l.sku)?.qtyOrdered ?? l.qty,
        unit_cost_rs: paisaToRs(l.costPaisa),
      })),
      total_rs: totalOf(lines),
    });
  }
  return result;
}

const notDraft = (head: OrderHead) =>
  new ToolProblem(`${head.poNumber} is ${head.status.replace("_", " ")}, so its lines can't change any more. Only a draft can be changed${head.status === "submitted" ? "; a manager can reject it, then start a new draft" : ""}.`);

// Change one line's quantity on a draft; 0 removes the line.
export async function updateOrderLine(query: Query, who: Who, po: string, rawSku: string, qty: number): Promise<OrderView> {
  const head = await orderHead(query, who, po, true);
  if (head.status !== "draft") throw notDraft(head);
  const skuText = normalizeSku(rawSku);
  const line = (await orderLines(query, who, head.id)).find((l) => l.sku === skuText);
  if (!line) throw new ToolProblem(`${skuText} is not on ${head.poNumber}. To add it, use add_to_order.`);
  if (qty === 0) await query("DELETE FROM purchase_order_lines WHERE org_id = $1 AND po_id = $2 AND product_id = $3", [who.orgId, head.id, line.productId]);
  else await query("UPDATE purchase_order_lines SET qty_ordered = $4 WHERE org_id = $1 AND po_id = $2 AND product_id = $3", [who.orgId, head.id, line.productId, qty]);
  return view(head, await orderLines(query, who, head.id));
}

// ---- Moving an order along ---------------------------------------------------

export async function submitOrder(query: Query, who: Who, po: string): Promise<OrderView> {
  const head = await orderHead(query, who, po, true);
  if (head.status !== "draft") throw new ToolProblem(`${head.poNumber} is already ${head.status.replace("_", " ")}; only a draft can be submitted.`);
  const lines = await orderLines(query, who, head.id);
  if (!lines.length) throw new ToolProblem(`${head.poNumber} has no lines yet. Add items with add_to_order first.`);
  // The order's clock (order-workflow.ts) is named after the order, and the
  // name is kept on the row: the run checks it, so only THIS order's run counts.
  await query("UPDATE purchase_orders SET status = 'submitted', submitted_by = $3, submitted_at = now(), workflow_instance_id = $4 WHERE org_id = $1 AND id = $2", [
    who.orgId,
    head.id,
    who.userId,
    poRunId(who.orgId, head.id),
  ]);
  // submit_order then starts the clock (order-runs.ts), after this commits.
  return view({ ...head, status: "submitted", submittedBy: who.userId, submittedAt: new Date().toISOString() }, lines);
}

// What approving would mean, BEFORE asking the person to confirm: the order
// must be waiting for approval, and above the approval limit only the owner
// may approve. Refusing here means nobody is asked to confirm something that
// would be refused anyway.
export async function checkApproval(query: Query, who: Who, po: string, limitRs: number): Promise<OrderView> {
  const order = await getOrder(query, who, po);
  approvable(order, who, limitRs);
  return order;
}

function approvable(order: OrderView, who: Who, limitRs: number) {
  if (order.status !== "submitted") {
    throw new ToolProblem(`${order.po_number} is ${order.status.replace("_", " ")}; only a submitted order can be approved${order.status === "draft" ? " (submit it first with submit_order)" : ""}.`);
  }
  if (order.total_rs > limitRs && who.role !== "owner") {
    throw new ToolProblem(
      `${order.po_number} totals Rs ${order.total_rs.toLocaleString("en-US")}, above the shop's approval limit of Rs ${limitRs.toLocaleString("en-US")}. Only the owner can approve it.`,
    );
  }
}

export async function approveOrder(query: Query, who: Who, po: string, limitRs: number, timeZone: string): Promise<OrderView> {
  const head = await orderHead(query, who, po, true);
  const lines = await orderLines(query, who, head.id);
  // Checked again under the lock: the order may have changed since the person
  // was asked to confirm.
  approvable(view(head, lines), who, limitRs);
  const [r] = await query(
    `UPDATE purchase_orders
     SET status = 'approved', approved_by = $3, approved_at = now(), expected_on = (now() AT TIME ZONE $4)::date + $5::int
     WHERE org_id = $1 AND id = $2
     RETURNING to_char(expected_on, 'YYYY-MM-DD') AS expected_on, approved_at`,
    [who.orgId, head.id, who.userId, timeZone, head.supplier.leadTimeDays],
  );
  await resolveReminders(query, who, head.id, ["approval_pending"]);
  return view({ ...head, status: "approved", approvedBy: who.userId, approvedAt: iso(r!.approved_at)!, expectedOn: String(r!.expected_on) }, lines);
}

export async function rejectOrder(query: Query, who: Who, po: string, reason: string): Promise<OrderView> {
  const head = await orderHead(query, who, po, true);
  if (head.status !== "submitted") throw new ToolProblem(`${head.poNumber} is ${head.status.replace("_", " ")}; only a submitted order can be rejected.`);
  await query(
    "UPDATE purchase_orders SET status = 'rejected', rejected_by = $3, rejected_at = now(), reject_reason = $4 WHERE org_id = $1 AND id = $2",
    [who.orgId, head.id, who.userId, reason],
  );
  await resolveReminders(query, who, head.id, ["approval_pending"]);
  return view({ ...head, status: "rejected", rejectedBy: who.userId, rejectedAt: new Date().toISOString(), rejectReason: reason }, await orderLines(query, who, head.id));
}

// What cancelling would mean, before asking the person to confirm.
export async function checkCancel(query: Query, who: Who, po: string): Promise<OrderView> {
  const order = await getOrder(query, who, po);
  if (!OPEN_STATUSES.includes(order.status)) throw new ToolProblem(`${order.po_number} is already ${order.status.replace("_", " ")}; there is nothing to cancel.`);
  return order;
}

export async function cancelOrder(query: Query, who: Who, po: string, reason?: string): Promise<OrderView> {
  const head = await orderHead(query, who, po, true);
  if (!OPEN_STATUSES.includes(head.status)) throw new ToolProblem(`${head.poNumber} is already ${head.status.replace("_", " ")}; there is nothing to cancel.`);
  await query(
    "UPDATE purchase_orders SET status = 'cancelled', cancelled_by = $3, cancelled_at = now(), cancel_reason = $4 WHERE org_id = $1 AND id = $2",
    [who.orgId, head.id, who.userId, reason ?? null],
  );
  // A shortage claim stays open: goods that arrived short are still owed.
  await resolveReminders(query, who, head.id, ["approval_pending", "delivery_due", "delivery_overdue"]);
  // cancel_order then stops the order's clock (order-runs.ts), after this commits.
  return view(
    { ...head, status: "cancelled", cancelledBy: who.userId, cancelledAt: new Date().toISOString(), ...(reason ? { cancelReason: reason } : {}) },
    await orderLines(query, who, head.id),
  );
}

// The order's row id and its clock's run id (null before it was submitted),
// for the tools that start, wake or stop the clock.
export async function orderRun(query: Query, who: Pick<Who, "orgId">, po: string): Promise<{ poId: number; poNumber: string; runId: string | null }> {
  const poNumber = normalizePo(po);
  const [r] = await query("SELECT id, workflow_instance_id FROM purchase_orders WHERE org_id = $1 AND po_number = $2", [who.orgId, poNumber]);
  if (!r) throw notFound("purchase order", poNumber, "list_purchase_orders");
  return { poId: toNumber(r.id), poNumber, runId: r.workflow_instance_id ? String(r.workflow_instance_id) : null };
}

async function resolveReminders(query: Query, who: Who, poId: number, kinds: string[]) {
  await query(
    "UPDATE reminders SET resolved_at = now(), resolved_by = $3 WHERE org_id = $1 AND po_id = $2 AND kind = ANY($4::text[]) AND resolved_at IS NULL",
    [who.orgId, poId, who.userId, kinds],
  );
}

// ---- Deliveries --------------------------------------------------------------

export interface DeliveryLineInput {
  sku: string;
  received: number;
  damaged?: number;
  short?: number;
}

export interface DeliveryResult {
  order: OrderView;
  delivery_id: number;
  // Present when units arrived short or damaged: the supplier must be told
  // before their return window closes.
  shortage_claim?: { units_short: number; units_damaged: number; claim_by: string; return_terms: string };
}

// Records a delivery against an approved order, ALL OR NOTHING: good units go
// on the shelf (a 'receipt' movement), damaged and missing units are written
// down and a shortage claim reminder is opened with the supplier's return
// deadline, so the claim is not missed again (client list, PLAN.md section 1).
export async function recordDelivery(query: Query, who: Who, po: string, input: DeliveryLineInput[], note: string, timeZone: string): Promise<DeliveryResult> {
  const head = await orderHead(query, who, po, true);
  if (head.status !== "approved" && head.status !== "partially_received") {
    throw new ToolProblem(
      `${head.poNumber} is ${head.status.replace("_", " ")}. A delivery can only be recorded against an approved order${head.status === "submitted" ? " (it still needs a manager's approval)" : ""}.`,
    );
  }
  const lines = await orderLines(query, who, head.id);
  const bySku = new Map(lines.map((l) => [l.sku, l]));
  const problems: string[] = repeatedSkus(input.map((l) => l.sku)).map((s) => `${s}: listed more than once`);
  const ok: { line: OrderLine; received: number; damaged: number; short: number }[] = [];
  for (const l of input) {
    const skuText = normalizeSku(l.sku);
    const line = bySku.get(skuText);
    const damaged = l.damaged ?? 0;
    const short = l.short ?? 0;
    if (!line) {
      problems.push(`${skuText}: not on ${head.poNumber} (it has: ${lines.map((x) => x.sku).join(", ")})`);
      continue;
    }
    if (l.received + damaged + short === 0) {
      problems.push(`${skuText}: give a received, damaged or short quantity above 0 (or leave the line out)`);
      continue;
    }
    // Short units were never on the shelf, so a later delivery may still bring them.
    const stillExpected = line.qtyOrdered - line.received - line.damaged;
    if (l.received + damaged + short > stillExpected) {
      problems.push(`${skuText} (${line.name}): ${line.qtyOrdered} ordered, ${line.received + line.damaged} already arrived, so at most ${stillExpected} more (received + damaged + short)`);
      continue;
    }
    ok.push({ line, received: l.received, damaged, short });
  }
  if (problems.length) throw new ToolProblem(`Nothing was saved. Fix these lines and send all of them again:\n- ${[...new Set(problems)].join("\n- ")}`);

  const [delivery] = await query("INSERT INTO deliveries (org_id, po_id, received_by, note) VALUES ($1, $2, $3, $4) RETURNING id", [who.orgId, head.id, who.userId, note]);
  const deliveryId = toNumber(delivery!.id);
  await query(
    `INSERT INTO delivery_lines (org_id, delivery_id, product_id, qty_received, qty_damaged, qty_short)
     SELECT $1, $2, x.product_id, x.received, x.damaged, x.short
     FROM unnest($3::bigint[], $4::int[], $5::int[], $6::int[]) AS x(product_id, received, damaged, short)`,
    [who.orgId, deliveryId, ok.map((o) => o.line.productId), ok.map((o) => o.received), ok.map((o) => o.damaged), ok.map((o) => o.short)],
  );
  const stocked = ok.filter((o) => o.received > 0);
  if (stocked.length) {
    await query(
      `INSERT INTO stock_movements (org_id, product_id, qty_change, kind, reference, created_by)
       SELECT $1, x.product_id, x.qty, 'receipt', $4, $5
       FROM unnest($2::bigint[], $3::int[]) AS x(product_id, qty)`,
      [who.orgId, stocked.map((o) => o.line.productId), stocked.map((o) => o.received), head.poNumber, who.userId],
    );
  }

  // Received in full when every line is accounted for (good, damaged or short).
  const after = await orderLines(query, who, head.id);
  const complete = after.every((l) => l.received + l.damaged + l.short >= l.qtyOrdered);
  const status: OrderStatus = complete ? "received" : "partially_received";
  if (status !== head.status) await query("UPDATE purchase_orders SET status = $3 WHERE org_id = $1 AND id = $2", [who.orgId, head.id, status]);
  if (complete) await resolveReminders(query, who, head.id, ["delivery_due", "delivery_overdue"]);

  const unitsShort = ok.reduce((n, o) => n + o.short, 0);
  const unitsDamaged = ok.reduce((n, o) => n + o.damaged, 0);
  let claim: DeliveryResult["shortage_claim"];
  if (unitsShort + unitsDamaged > 0) {
    // Due on the last day of the supplier's return window, end of that day in
    // the shop's time zone. At most one open claim per order (0005's unique
    // index): a second short delivery adds to what the open claim is about.
    const [r] = await query(
      `INSERT INTO reminders (org_id, po_id, kind, due_at, note)
       VALUES ($1, $2, 'shortage_claim', (((now() AT TIME ZONE $3)::date + $4::int + 1)::timestamp AT TIME ZONE $3) - interval '1 second', $5)
       ON CONFLICT (org_id, po_id, kind) WHERE resolved_at IS NULL DO NOTHING
       RETURNING due_at`,
      [who.orgId, head.id, timeZone, head.supplier.returnWindowDays, `${unitsShort} short, ${unitsDamaged} damaged`],
    );
    const due = r?.due_at
      ? r.due_at
      : (await query("SELECT due_at FROM reminders WHERE org_id = $1 AND po_id = $2 AND kind = 'shortage_claim' AND resolved_at IS NULL", [who.orgId, head.id]))[0]?.due_at;
    claim = {
      units_short: unitsShort,
      units_damaged: unitsDamaged,
      claim_by: due ? new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(due as string)) : "",
      return_terms: head.supplier.returnTerms,
    };
  }
  return { order: view({ ...head, status }, after), delivery_id: deliveryId, ...(claim ? { shortage_claim: claim } : {}) };
}

// ---- What needs someone's attention -------------------------------------------

export async function whatsPending(query: Query, who: Pick<Who, "orgId">, timeZone: string) {
  const orders = await query(
    `SELECT po.po_number, po.status, s.name AS supplier, po.submitted_at, to_char(po.expected_on, 'YYYY-MM-DD') AS expected_on,
            (po.expected_on < (now() AT TIME ZONE $2)::date - 2) AS late,
            coalesce((SELECT sum(l.qty_ordered * l.unit_cost_paisa) FROM purchase_order_lines l WHERE l.org_id = po.org_id AND l.po_id = po.id), 0)::text AS total_paisa
     FROM purchase_orders po
     JOIN suppliers s ON s.org_id = po.org_id AND s.id = po.supplier_id
     WHERE po.org_id = $1
       AND (po.status IN ('draft', 'submitted')
            OR (po.status IN ('approved', 'partially_received') AND po.expected_on <= (now() AT TIME ZONE $2)::date))
     ORDER BY po.created_at`,
    [who.orgId, timeZone],
  );
  const claims = await query(
    `SELECT po.po_number, s.name AS supplier, s.return_terms, r.due_at, r.note
     FROM reminders r
     JOIN purchase_orders po ON po.org_id = r.org_id AND po.id = r.po_id
     JOIN suppliers s ON s.org_id = po.org_id AND s.id = po.supplier_id
     WHERE r.org_id = $1 AND r.kind = 'shortage_claim' AND r.resolved_at IS NULL
     ORDER BY r.due_at`,
    [who.orgId],
  );
  const day = (v: unknown) => new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(v as string));
  const pick = (status: string[]) => orders.filter((o) => status.includes(String(o.status)));
  return {
    waiting_for_approval: pick(["submitted"]).map((o) => ({
      po_number: String(o.po_number),
      supplier: String(o.supplier),
      total_rs: paisaToRs(o.total_paisa),
      submitted_on: o.submitted_at ? day(o.submitted_at) : "",
    })),
    deliveries_due: orders
      .filter((o) => (o.status === "approved" || o.status === "partially_received") && !o.late)
      .map((o) => ({ po_number: String(o.po_number), supplier: String(o.supplier), expected_on: String(o.expected_on), late: false })),
    deliveries_late: orders
      .filter((o) => (o.status === "approved" || o.status === "partially_received") && o.late)
      .map((o) => ({ po_number: String(o.po_number), supplier: String(o.supplier), expected_on: String(o.expected_on), late: true })),
    shortage_claims: claims.map((c) => ({
      po_number: String(c.po_number),
      supplier: String(c.supplier),
      claim_by: day(c.due_at),
      what: String(c.note ?? ""),
      return_terms: String(c.return_terms ?? ""),
    })),
    open_drafts: pick(["draft"]).map((o) => ({ po_number: String(o.po_number), supplier: String(o.supplier), total_rs: paisaToRs(o.total_paisa) })),
  };
}
