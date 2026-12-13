// Money. The database keeps whole PAISA (bigint), so adding up an order never
// has a rounding error; people and tools talk in RUPEES. This file is the one
// place where one becomes the other.
//
// pg sends a bigint as text (it can be bigger than a JavaScript number can
// hold exactly). The shop's sums are far below that limit (9 x 10^15 paisa is
// Rs 90 trillion), so Number() is exact here.

export const toNumber = (v: unknown): number => (v === null || v === undefined ? 0 : Number(v));

export const paisaToRs = (paisa: unknown): number => toNumber(paisa) / 100;

// Whole rupees or rupees with up to 2 decimals -> paisa. Anything else is a bug
// in the caller, because the schemas only allow these.
export function rsToPaisa(rs: number): number {
  const paisa = Math.round(rs * 100);
  if (!Number.isSafeInteger(paisa) || paisa < 0) throw new Error("not an amount of money");
  return paisa;
}

// "Rs 1,234" or "Rs 1,234.50".
export function formatRs(rs: number): string {
  const whole = Number.isInteger(rs);
  return `Rs ${rs.toLocaleString("en-US", { minimumFractionDigits: whole ? 0 : 2, maximumFractionDigits: 2 })}`;
}

// A price as people write it in a price list: "950", "950.5", "1,250.00",
// "Rs 1,250". Returns paisa, or undefined if it isn't a plain amount.
export function parseRupees(text: string): number | undefined {
  const cleaned = text.replace(/^rs\.?\s*/i, "").replace(/,/g, "").trim();
  if (!/^[0-9]{1,9}(\.[0-9]{1,2})?$/.test(cleaned)) return undefined;
  const paisa = rsToPaisa(Number(cleaned));
  return paisa > 0 ? paisa : undefined;
}
