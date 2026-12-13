// Small pure helpers (unit-tested in test/widgets.test.ts).

// Rupees the way the shop writes them: "Rs 12,500". Whole rupees; the server
// keeps paisa and rounds once, so the page only formats.
export function rs(amount: number): string {
  if (!Number.isFinite(amount)) return "Rs 0";
  const n = Math.round(amount);
  return `${n < 0 ? "-" : ""}Rs ${Math.abs(n).toLocaleString("en")}`;
}

// A plain count with thousands separators: 1,250.
export const count = (n: number): string => (Number.isFinite(n) ? Math.round(n).toLocaleString("en") : "0");

// The unit's word for a number: 1 bag, 2 bags, 3 kg (kg has no plural).
export const unitWord = (n: number, unit: string): string => (n === 1 || unit === "kg" || unit.endsWith("s") ? unit : `${unit}s`);

// "18 pieces", "1 bag", "3 kg": a number with its unit, the way staff say it.
export const units = (n: number, unit: string): string => `${count(n)} ${unitWord(n, unit)}`;

// A short axis label for a number: 1.2M, 340k, 950.
export function compact(n: number): string {
  return new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 }).format(n);
}

// Bar lengths for the chart: each value as a share (0..1) of the biggest one.
// Negative or non-finite values count as 0, and all-zero data gives all zeros
// (no divide by zero).
export function barShares(values: number[]): number[] {
  const safe = values.map((v) => (Number.isFinite(v) && v > 0 ? v : 0));
  const max = Math.max(0, ...safe);
  return safe.map((v) => (max === 0 ? 0 : v / max));
}

// The largest quantity the server accepts on an order line (MAX_QTY in src/inputs.ts).
export const MAX_QTY = 1_000_000;

// What the server accepts for an order line: a whole number from 1 to MAX_QTY.
// Anything else (decimals, "1e3", minus signs, words) is refused here, before a call.
export function parseQuantity(text: string): number | null {
  if (!/^\d{1,7}$/.test(text.trim())) return null;
  const n = Number(text);
  return n >= 1 && n <= MAX_QTY ? n : null;
}

// Days of stock left, as staff read it: "Out", "1.5 days", "60+ days", "No sales".
export function daysLeft(days: number | undefined, onHand: number): string {
  if (onHand <= 0) return "Out";
  if (days === undefined) return "No sales";
  if (days > 60) return "60+ days";
  return `${days < 10 ? days.toFixed(1).replace(/\.0$/, "") : Math.round(days)} day${days === 1 ? "" : "s"}`;
}

// The words on a status chip. The word is always shown, so colour is never the only signal.
export const STATUS_LABEL = { out: "Out", low: "Low", slow: "Slow", ok: "OK" } as const;

// An order status as words: "partially_received" -> "Partly received".
export function orderStatusLabel(status: string): string {
  const words: Record<string, string> = {
    draft: "Draft",
    submitted: "Waiting for approval",
    approved: "Approved",
    rejected: "Rejected",
    partially_received: "Partly received",
    received: "Received",
    cancelled: "Cancelled",
  };
  return words[status] ?? status;
}

// "2026-12-13T05:00:00.000Z" -> "13 Dec 2026". A date with no time stays as it is
// (but shortened the same way); anything unreadable is shown unchanged.
export function shortDate(iso: string): string {
  const m = /^(\d{4})-(0[1-9]|1[0-2])-(\d{2})/.exec(iso);
  if (!m) return iso;
  const month = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][Number(m[2]) - 1]!;
  return `${Number(m[3])} ${month} ${m[1]}`;
}

// Is this link one the order card may open? Only https://wa.me links, the only
// kind the server makes (src/whatsapp.ts). Anything else is shown, never opened.
export function isWhatsAppLink(url: string): boolean {
  try {
    const u = new URL(url);
    return u.protocol === "https:" && u.hostname === "wa.me";
  } catch {
    return false;
  }
}
