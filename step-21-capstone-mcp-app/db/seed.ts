// Loads one demo company into the inventory database (PLAN.md Phase 2).
// Used by scripts/seed.ts (from my PC, as the OWNER role) and by the SQL tests.
//
// It writes the company's suppliers, products and prices, then walks through
// its history day by day, the way the shop lived it:
//   morning   deliveries (before Stockroom: from the paper register; after:
//             against purchase orders), a shelf count
//   closing   the day's sales, entered as one batch, as the shop does
// and keeps its own running stock, so it never sells what isn't there. The
// database checks that too: the stock trigger (0004) refuses any day that
// would go below zero, and the order triggers (0005) refuse an illegal status
// change, so the seed goes through the same rules as the app.
//
// Same input, same data: a small seeded random generator makes the daily sales,
// so every run (and every test) gets the same numbers. Dates are counted back
// from `now`, so "six weeks of history ending yesterday" stays true whenever
// it is seeded.
import type { CompanySeed, OrderSeed, ProductSeed, SupplierSeed } from "./seed-data.ts";

export type Row = Record<string, unknown>;
export type Run = (text: string, params: unknown[]) => Promise<Row[]>;

// Demo people. Real user ids come from sign-in (Phase 7); until then the
// demo's orders show these.
export const DEMO_USERS = { owner: "demo-owner", manager: "demo-manager", staff: "demo-staff", history: "seed-history" } as const;

const DAY_MS = 86_400_000;
const PKT_OFFSET_MS = 5 * 3_600_000; // Pakistan is UTC+5 all year (no daylight saving)
const paisa = (rs: number) => Math.round(rs * 100);

// A tiny deterministic random generator (mulberry32), seeded from the sku.
function randomFor(text: string): () => number {
  let seed = 2166136261;
  for (const ch of text) seed = Math.imul(seed ^ ch.charCodeAt(0), 16777619);
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = seed;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// The shop's calendar: day 0 is the start of the history, day `historyDays` is today.
function calendar(now: Date, historyDays: number) {
  const pkt = new Date(now.getTime() + PKT_OFFSET_MS);
  const todayMidnightUtc = Date.UTC(pkt.getUTCFullYear(), pkt.getUTCMonth(), pkt.getUTCDate()) - PKT_OFFSET_MS;
  const midnight = (day: number) => todayMidnightUtc - (historyDays - day) * DAY_MS;
  return {
    // A time of day in Pakistan, as a real instant.
    at: (day: number, hour: number) => new Date(midnight(day) + hour * 3_600_000),
    // The Pakistan date of a day, as YYYY-MM-DD.
    date: (day: number) => new Date(midnight(day) + PKT_OFFSET_MS).toISOString().slice(0, 10),
  };
}

// INSERT many rows in one statement, with every value as a parameter.
async function insertRows(run: Run, table: string, columns: string[], rows: unknown[][], returning = ""): Promise<Row[]> {
  if (rows.length === 0) return [];
  const params: unknown[] = [];
  const tuples = rows.map((row) => `(${row.map((value) => { params.push(value); return `$${params.length}`; }).join(", ")})`);
  return run(`INSERT INTO ${table} (${columns.join(", ")}) VALUES ${tuples.join(", ")}${returning ? ` RETURNING ${returning}` : ""}`, params);
}

interface Movement {
  sku: string;
  qty: number;
  kind: "sale" | "damage" | "own_use" | "receipt" | "count_adjust" | "opening";
  reference: string;
  by: string;
  at: Date;
}

export interface SeedSummary {
  products: number;
  suppliers: number;
  movements: number;
  orders: number;
}

export async function seedCompany(run: Run, orgId: string, company: CompanySeed, now: Date = new Date()): Promise<SeedSummary> {
  if (!orgId) throw new Error("seedCompany needs a company id");
  const existing = await run("SELECT 1 FROM products WHERE org_id = $1 LIMIT 1", [orgId]);
  if (existing.length) throw new Error(`Company ${orgId} already has products. The seed only loads an empty company.`);

  const H = company.historyDays;
  const start = H - company.stockroomDays; // first day on Stockroom
  const cal = calendar(now, H);
  const supplierByKey = new Map<string, SupplierSeed>(company.suppliers.map((s) => [s.key, s]));
  const supplierIndex = new Map<string, number>(company.suppliers.map((s, i) => [s.key, i]));
  const productBySku = new Map<string, ProductSeed>(company.products.map((p) => [p.sku, p]));

  // ---- settings, suppliers, products, prices ---------------------------------
  await run(
    "INSERT INTO company_settings (org_id, approval_limit_paisa, time_zone, low_stock_safety_days, updated_by) VALUES ($1, $2, 'Asia/Karachi', $3, $4)",
    [orgId, paisa(company.settings.approvalLimitRs), company.settings.lowStockSafetyDays, DEMO_USERS.owner],
  );

  const supplierRows = await insertRows(
    run,
    "suppliers",
    ["org_id", "name", "whatsapp", "payment_days", "return_window_days", "return_terms", "lead_time_days", "notes", "created_at"],
    company.suppliers.map((s) => [orgId, s.name, s.whatsapp, s.paymentDays, s.returnWindowDays, s.returnTerms, s.leadTimeDays, s.notes, cal.at(0, 8)]),
    "id, name",
  );
  const supplierId = new Map<string, number>();
  for (const s of company.suppliers) supplierId.set(s.key, Number(supplierRows.find((r) => r.name === s.name)?.id));

  const productRows = await insertRows(
    run,
    "products",
    ["org_id", "sku", "name", "category", "unit", "reorder_point", "created_at"],
    company.products.map((p) => [orgId, p.sku, p.name, p.category, p.unit, p.reorderPoint, cal.at(0, 8)]),
    "id, sku",
  );
  const productId = new Map<string, number>(productRows.map((r) => [String(r.sku), Number(r.id)]));

  // The price each supplier charges for each product: (supplier key, sku) -> paisa.
  const cost = new Map<string, number>();
  const priceRows: unknown[][] = [];
  for (const p of company.products) {
    cost.set(`${p.supplier}|${p.sku}`, paisa(p.costRs));
    priceRows.push([orgId, supplierId.get(p.supplier), productId.get(p.sku), p.packSize ?? 1, paisa(p.costRs), true]);
    for (const other of p.alsoFrom ?? []) {
      cost.set(`${other.supplier}|${p.sku}`, paisa(other.costRs));
      priceRows.push([orgId, supplierId.get(other.supplier), productId.get(p.sku), p.packSize ?? 1, paisa(other.costRs), false]);
    }
  }
  await insertRows(run, "supplier_products", ["org_id", "supplier_id", "product_id", "pack_size", "unit_cost_paisa", "preferred"], priceRows);

  // ---- purchase orders (made on Stockroom, so all from `start` on) -------------
  const deliveriesByDay = new Map<number, Movement[]>();
  const orders = [...company.orders].sort((a, b) => a.createdDay - b.createdDay);
  let number = 0;
  for (const order of orders) {
    number++;
    await seedOrder(order, `PO-${String(number).padStart(4, "0")}`);
  }
  if (number) await run("INSERT INTO order_counters (org_id, next_no) VALUES ($1, $2)", [orgId, number + 1]);

  async function seedOrder(order: OrderSeed, poNumber: string) {
    const supplier = supplierByKey.get(order.supplier)!;
    const d = order.createdDay;
    const [po] = await run(
      "INSERT INTO purchase_orders (org_id, po_number, supplier_id, note, created_by, created_at) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id",
      [orgId, poNumber, supplierId.get(order.supplier), order.note ?? "", DEMO_USERS.staff, cal.at(d, 11)],
    );
    const poId = Number(po!.id);
    const lines = order.lines.map((l) => {
      const unitCost = cost.get(`${order.supplier}|${l.sku}`);
      if (unitCost === undefined) throw new Error(`${supplier.name} does not sell ${l.sku} in the seed data`);
      return { ...l, unitCost };
    });
    // Lines go in while the order is a draft (the database refuses them later).
    await insertRows(
      run,
      "purchase_order_lines",
      ["org_id", "po_id", "product_id", "qty_ordered", "unit_cost_paisa"],
      lines.map((l) => [orgId, poId, productId.get(l.sku), l.qty, l.unitCost]),
    );
    if (order.stage === "draft") return;

    await run("UPDATE purchase_orders SET status = 'submitted', submitted_by = $3, submitted_at = $4 WHERE org_id = $1 AND id = $2", [orgId, poId, DEMO_USERS.staff, cal.at(d, 11.5)]);
    if (order.stage === "submitted") {
      await run("INSERT INTO reminders (org_id, po_id, kind, due_at, note) VALUES ($1, $2, 'approval_pending', $3, 'Waiting for approval.')", [
        orgId, poId, new Date(cal.at(d, 11.5).getTime() + DAY_MS),
      ]);
      return;
    }

    // Above the company's limit only the owner may approve.
    const total = lines.reduce((sum, l) => sum + l.qty * l.unitCost, 0);
    const approver = total > paisa(company.settings.approvalLimitRs) ? DEMO_USERS.owner : DEMO_USERS.manager;
    const dueDay = d + supplier.leadTimeDays;
    await run("UPDATE purchase_orders SET status = 'approved', approved_by = $3, approved_at = $4, expected_on = $5 WHERE org_id = $1 AND id = $2", [
      orgId, poId, approver, cal.at(d, 13), cal.date(dueDay),
    ]);

    if (order.stage === "approved_overdue") {
      // Due on the expected day, late two days after it (PLAN.md 2.6).
      await run("INSERT INTO reminders (org_id, po_id, kind, due_at, note) VALUES ($1, $2, 'delivery_overdue', $3, 'The delivery is late.')", [
        orgId, poId, cal.at(dueDay + 2, 10),
      ]);
      return;
    }

    // received_short: arrives on the due day, with some units missing.
    const [delivery] = await run("INSERT INTO deliveries (org_id, po_id, received_by, received_at) VALUES ($1, $2, $3, $4) RETURNING id", [
      orgId, poId, DEMO_USERS.staff, cal.at(dueDay, 10),
    ]);
    const shortOf = new Map((order.shortages ?? []).map((s) => [s.sku, s.short]));
    await insertRows(
      run,
      "delivery_lines",
      ["org_id", "delivery_id", "product_id", "qty_received", "qty_short"],
      lines.map((l) => [orgId, delivery!.id, productId.get(l.sku), l.qty - (shortOf.get(l.sku) ?? 0), shortOf.get(l.sku) ?? 0]),
    );
    await run("UPDATE purchase_orders SET status = 'received' WHERE org_id = $1 AND id = $2", [orgId, poId]);
    const missing = [...shortOf].map(([sku, n]) => `${n} x ${sku}`).join(", ");
    if (missing) {
      await run("INSERT INTO reminders (org_id, po_id, kind, due_at, note) VALUES ($1, $2, 'shortage_claim', $3, $4)", [
        orgId, poId, new Date(cal.at(dueDay, 10).getTime() + supplier.returnWindowDays * DAY_MS), `Short: ${missing}. Claim before the return window closes.`,
      ]);
    }
    const arrivals = deliveriesByDay.get(dueDay) ?? [];
    for (const l of lines) {
      const good = l.qty - (shortOf.get(l.sku) ?? 0);
      if (good > 0) arrivals.push({ sku: l.sku, qty: good, kind: "receipt", reference: poNumber, by: DEMO_USERS.staff, at: cal.at(dueDay, 10) });
    }
    deliveriesByDay.set(dueDay, arrivals);
  }

  // ---- the history, day by day --------------------------------------------------
  const onHand = new Map<string, number>(company.products.map((p) => [p.sku, 0]));
  const random = new Map(company.products.map((p) => [p.sku, randomFor(p.sku)]));
  // The fast seller's two deliveries: it runs out, is refilled, and is refilled
  // once more so that it ends just above zero (see the Story type).
  const lowRefill1 = Math.floor((H - 16) / 2);
  const lowRefill2 = H - 16;
  const countDay = company.count ? H - company.count.daysAgo : -1;
  let movementCount = 0;

  for (let day = 0; day < H; day++) {
    const today: Movement[] = [];
    const add = (m: Movement) => {
      onHand.set(m.sku, onHand.get(m.sku)! + m.qty);
      today.push(m);
    };
    const history = day < start;
    const by = history ? DEMO_USERS.history : DEMO_USERS.staff;

    for (const p of company.products) {
      const story = p.story ?? "normal";
      const pack = p.packSize ?? 1;
      const roundUp = (n: number) => Math.max(pack, Math.ceil(n / pack) * pack);
      const stock = onHand.get(p.sku)!;
      const morning = cal.at(day, 10);

      if (day === 0) {
        const opening =
          story === "running_low" ? p.perDay * lowRefill1
          : story === "over_stocked" ? 40
          : story === "out" ? Math.ceil(p.perDay * 10)
          : Math.ceil(Math.max(p.perDay * 18, p.reorderPoint * 1.3));
        add({ sku: p.sku, qty: opening, kind: "opening", reference: "register-opening", by, at: cal.at(0, 8) });
        continue;
      }

      // Morning deliveries. Before Stockroom: from the register, on the
      // supplier's delivery day, when stock was getting low.
      let receive = 0;
      if (story === "running_low") {
        if (day === lowRefill1) receive = p.perDay * (lowRefill2 - lowRefill1) - stock;
        if (day === lowRefill2) receive = p.perDay * (H - lowRefill2) + Math.round(p.perDay * 1.5) - stock;
      } else if (story === "over_stocked") {
        if (day === 12) receive = 240; // the over-order
      } else if (history && day % 7 === supplierIndex.get(p.supplier)! % 7 && (story !== "out" || day <= Math.floor(H / 3))) {
        // Weekly: below about 18 days of stock, fill up to about 30. The last
        // fill can be up to two weeks before today, so a few products end low
        // (something for suggest_reorder) without the shop looking empty.
        const threshold = Math.max(p.perDay * 18, p.reorderPoint * 2);
        const target = Math.max(p.perDay * 30, p.reorderPoint * 3);
        if (stock < threshold) receive = roundUp(target - stock);
      }
      if (receive > 0) add({ sku: p.sku, qty: receive, kind: "receipt", reference: "register", by, at: morning });
    }
    for (const arrival of deliveriesByDay.get(day) ?? []) add(arrival);

    // A shelf count: the register said `expected`, the shelf had fewer.
    if (day === countDay && company.count) {
      const at = cal.at(day, 9);
      const [count] = await run("INSERT INTO stock_counts (org_id, counted_by, counted_at, note) VALUES ($1, $2, $3, 'Weekly shelf count') RETURNING id", [orgId, DEMO_USERS.staff, at]);
      const lines = company.count.lines.map((l) => {
        const expected = onHand.get(l.sku)!;
        return { sku: l.sku, expected, counted: Math.max(0, expected - l.missing) };
      });
      await insertRows(run, "stock_count_lines", ["org_id", "count_id", "product_id", "expected", "counted"], lines.map((l) => [orgId, count!.id, productId.get(l.sku), l.expected, l.counted]));
      for (const l of lines) {
        if (l.counted !== l.expected) add({ sku: l.sku, qty: l.counted - l.expected, kind: "count_adjust", reference: `count-${count!.id}`, by: DEMO_USERS.staff, at });
      }
    }

    // Write-offs during the day.
    for (const w of company.writeOffs ?? []) {
      const due = day === w.day || (w.every !== undefined && day > w.day && (day - w.day) % w.every === 0);
      const qty = Math.min(w.qty, onHand.get(w.sku)!);
      if (due && qty > 0) add({ sku: w.sku, qty: -qty, kind: w.kind, reference: w.kind === "damage" ? "damaged" : "staff-use", by, at: cal.at(day, 15) });
    }

    // Closing time: the day's sales, as one batch. Never more than is there.
    for (const p of company.products) {
      const r = random.get(p.sku)!();
      const wanted = p.story === "running_low" ? Math.round(p.perDay) : p.perDay >= 1 ? Math.round(p.perDay * (0.5 + r)) : r < p.perDay ? 1 : 0;
      const sold = Math.min(wanted, onHand.get(p.sku)!);
      if (sold > 0) add({ sku: p.sku, qty: -sold, kind: "sale", reference: `closing-${cal.date(day)}`, by, at: cal.at(day, 21.5) });
    }

    await insertRows(
      run,
      "stock_movements",
      ["org_id", "product_id", "qty_change", "kind", "reference", "created_by", "created_at"],
      today.map((m) => [orgId, productId.get(m.sku), m.qty, m.kind, m.reference, m.by, m.at]),
    );
    movementCount += today.length;
  }

  // Sanity check on our own bookkeeping (the database checked it too).
  for (const [sku, n] of onHand) if (n < 0 || !productBySku.has(sku)) throw new Error(`seed bookkeeping went wrong for ${sku}`);

  return { products: company.products.length, suppliers: company.suppliers.length, movements: movementCount, orders: orders.length };
}
