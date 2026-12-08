// Small pure helpers (unit-tested in test/widgets.test.ts).

// Money in the company's own currency, e.g. "PKR 12,500". Falls back to plain
// digits when the currency code is not one Intl knows.
export function money(amount: number, currency: string): string {
  try {
    return new Intl.NumberFormat("en", { style: "currency", currency, maximumFractionDigits: 0 }).format(amount);
  } catch {
    return `${currency} ${Math.round(amount).toLocaleString("en")}`;
  }
}

// A short axis label for a revenue number: 1.2M, 340k, 950.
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

// What the server accepts for a form line: a whole number from 1 to 10,000.
export function parseQuantity(text: string): number | null {
  if (!/^\d{1,5}$/.test(text.trim())) return null;
  const n = Number(text);
  return n >= 1 && n <= 10_000 ? n : null;
}

// "2026-03" -> "Mar 26". Anything that is not YYYY-MM is returned as it is.
export function monthLabel(label: string): string {
  const m = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(label);
  if (!m) return label;
  const name = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][Number(m[2]) - 1]!;
  return `${name} ${m[1]!.slice(2)}`;
}
